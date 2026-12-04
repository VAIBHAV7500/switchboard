import { CheckCircle2, Circle, ImageIcon } from "lucide-react";
import { Fragment, type ReactNode } from "react";
import { linesLabel, matchesText, type Field, type InputView, type OutputView } from "../../lib/tool-view";
import { cn } from "../../lib/utils";
import { CopyButton } from "../ui/copy-button";
import { Markdown } from "../ui/markdown";

/** A box of monospace text: commands, output, file lines. */
const BOX = "max-h-80 overflow-auto rounded-md bg-muted p-3 font-mono text-xs";
/** A box of Claude's prose (a page's answer, a subagent's prompt or report): bordered, since Markdown's code blocks are muted. */
const PROSE = "max-h-80 overflow-auto rounded-md border p-3";
const NOTE = "text-xs text-muted-foreground";
const LINK = "underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-ring";

/** Text a box's Copy button copies, and what the button calls it ("Copy the command"). */
interface Copyable {
  text: string;
  what: string;
}

/** One part of a call: a small label (and beside it a count or a place), then what it shows; Copy at the label's end. */
function Labelled({ label, aside, copy, children }: { label: string; aside?: string; copy?: Copyable; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-1">
        <span className="me-auto min-w-0 text-xs break-all text-muted-foreground">
          <span className="font-medium">{label}</span>
          {aside ? <span className="tabular-nums"> · {aside}</span> : null}
        </span>
        {copy ? <CopyButton text={copy.text} what={copy.what} /> : null}
      </div>
      {children}
    </div>
  );
}

/** A box of text the call gave or was given; its Copy is named for `what` (by default, the label: "Copy the output"). */
export function Excerpt({ label, text, tone, what = label.toLowerCase() }: { label: string; text: string; tone?: "error"; what?: string }) {
  return (
    <Labelled label={label} copy={{ text, what }}>
      <pre className={cn(BOX, "break-words whitespace-pre-wrap", tone === "error" && "bg-attention-soft text-attention-soft-foreground")}>{text}</pre>
    </Labelled>
  );
}

function WebLink({ url, children, className }: { url: string; children: ReactNode; className?: string }) {
  return (
    <a href={url} target="_blank" rel="noreferrer noopener" className={cn(LINK, className)}>
      {children}
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

function Options({ options }: { options: string[] }) {
  if (!options.length) return null;
  return (
    <ul aria-label="Options" className="flex flex-wrap gap-1">
      {options.map((o) => (
        <li key={o} className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-xs break-all">
          {o}
        </li>
      ))}
    </ul>
  );
}

/** Keys as the tool names them; short values beside them, long or nested ones in a box below. */
function Fields({ fields }: { fields: Field[] }) {
  return (
    <dl className="flex flex-col gap-2" data-fields>
      {fields.map((f) =>
        f.block ? (
          <div key={f.key} className="flex flex-col gap-1">
            <dt className="flex items-center gap-1 font-mono text-xs text-muted-foreground">
              <span className="me-auto min-w-0 break-all">{f.key}</span>
              <CopyButton text={f.value} what={f.key} />
            </dt>
            <dd>
              <pre className={cn(BOX, "break-words whitespace-pre-wrap")}>{f.value}</pre>
            </dd>
          </div>
        ) : (
          <div key={f.key} className="flex flex-wrap gap-x-2 font-mono text-xs">
            <dt className="text-muted-foreground">{f.key}</dt>
            <dd className="min-w-0 break-all">{f.value}</dd>
          </div>
        ),
      )}
    </dl>
  );
}

function Questions({ view }: { view: Extract<InputView, { type: "questions" }> }) {
  return (
    <ol className="flex flex-col gap-4" data-questions>
      {view.questions.map((q) => (
        <li key={q.question} className="flex flex-col gap-2">
          <p className="text-sm font-medium break-words">
            {q.header ? <span className="mr-2 text-xs font-normal text-muted-foreground uppercase">{q.header}</span> : null}
            {q.question}
          </p>
          <ul className="flex flex-col gap-1">
            {q.options.map((o) => (
              // Picked shows as a check and the word "chosen" to screen readers; the fill only repeats it.
              <li key={o.label} className={cn("flex items-start gap-2 rounded-md px-2 py-1 text-sm", o.chosen && "bg-active-soft text-active-soft-foreground")} data-option={o.chosen ? "chosen" : "other"}>
                {o.chosen ? <CheckCircle2 aria-hidden="true" className="mt-0.5 size-4 shrink-0" /> : <Circle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />}
                <span className="flex min-w-0 flex-col break-words">
                  <span className={cn(o.chosen && "font-medium")}>
                    {o.label}
                    {o.chosen ? <span className="sr-only"> (chosen)</span> : null}
                  </span>
                  {o.description ? <span className={cn("text-xs", !o.chosen && "text-muted-foreground")}>{o.description}</span> : null}
                </span>
              </li>
            ))}
          </ul>
          {q.answer ? (
            <p className="text-sm break-words" data-typed-answer>
              <span className="text-muted-foreground">Answered: </span>
              {q.answer}
            </p>
          ) : null}
        </li>
      ))}
    </ol>
  );
}

/** What the call was given, in the form its tool takes it. */
export function ToolInput({ view }: { view: InputView }) {
  switch (view.type) {
    case "command":
      return (
        <>
          {view.description ? (
            <p className="text-sm break-words" data-command-description>
              {view.description}
            </p>
          ) : null}
          <Labelled label="Command" copy={{ text: view.command, what: "command" }}>
            <pre className={cn(BOX, "break-words whitespace-pre-wrap")} data-command>
              <span aria-hidden="true" className="text-muted-foreground select-none">
                ${" "}
              </span>
              {view.command}
            </pre>
          </Labelled>
        </>
      );
    case "file":
      return (
        <Labelled label="File">
          <p className="font-mono text-xs break-all">{view.path}</p>
        </Labelled>
      );
    case "pattern":
      return (
        <Labelled label="Pattern">
          <p className="font-mono text-xs break-all">
            <code className="rounded-md bg-muted px-1.5 py-0.5">{view.pattern}</code>
            {view.where ? <span className="text-muted-foreground"> in {view.where}</span> : null}
          </p>
          <Options options={view.options} />
        </Labelled>
      );
    case "fetch":
      return (
        <>
          <Labelled label="URL">{view.link ? <WebLink url={view.url} className="font-mono text-xs break-all">{view.url}</WebLink> : <p className="font-mono text-xs break-all">{view.url}</p>}</Labelled>
          {view.prompt ? (
            <Labelled label="Asked">
              <p className="text-sm break-words whitespace-pre-wrap">{view.prompt}</p>
            </Labelled>
          ) : null}
        </>
      );
    case "query":
      return (
        <Labelled label="Query">
          <p className="text-sm break-words">{view.query}</p>
          <Options options={view.options} />
        </Labelled>
      );
    case "agent":
      return (
        <>
          {view.description ? <p className="text-sm font-medium break-words">{view.description}</p> : null}
          {view.prompt ? (
            <Labelled label="Prompt" aside={view.agentType}>
              <div className={PROSE} data-agent-prompt>
                <Markdown text={view.prompt} />
              </div>
            </Labelled>
          ) : null}
        </>
      );
    case "questions":
      return <Questions view={view} />;
    case "fields":
      return view.fields.length ? (
        <Labelled label="Input">
          <Fields fields={view.fields} />
        </Labelled>
      ) : null;
  }
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** What the call gave back, in the form that reads best for its tool. */
export function ToolOutput({ view }: { view: OutputView }) {
  switch (view.type) {
    case "text":
      return <Excerpt label="Output" text={view.text} />;
    case "lines": {
      const gutter = `${String(view.from + Math.max(0, view.lines.length - 1)).length}ch`;
      return (
        <Labelled label={linesLabel(view)} copy={view.lines.length ? { text: view.lines.join("\n"), what: "lines" } : undefined}>
          {view.lines.length ? (
            <div className={cn(BOX, "px-0")} data-file-lines>
              {view.lines.map((line, i) => (
                <div key={i} className="flex gap-3 px-3">
                  <span className="shrink-0 text-right text-muted-foreground tabular-nums select-none" style={{ width: gutter }}>
                    {view.from + i}
                  </span>
                  <span className="min-w-0 break-words whitespace-pre-wrap">{line}</span>
                </div>
              ))}
            </div>
          ) : null}
          {view.moreChars ? (
            <p className={NOTE}>
              Only the first {plural(view.lines.length, "line was", "lines were")} kept; {view.moreChars.toLocaleString()} more characters weren’t.
            </p>
          ) : null}
        </Labelled>
      );
    }
    case "media":
      return (
        <Labelled label="Output">
          <p className="flex items-center gap-2 text-sm" data-media>
            <ImageIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
            {view.label}
          </p>
        </Labelled>
      );
    case "files":
      return (
        <Labelled label={view.total ? plural(view.total, "file", "files") : "No files found"} aside={view.base ? `in ${view.base}` : undefined}>
          {view.files.length ? (
            <ul className={cn(BOX, "flex flex-col gap-0.5")} data-files>
              {view.files.map((f) => {
                const cut = f.lastIndexOf("/") + 1;
                return (
                  <li key={f} className="break-all">
                    <span className="text-muted-foreground">{f.slice(0, cut)}</span>
                    {f.slice(cut)}
                  </li>
                );
              })}
            </ul>
          ) : null}
          {view.more > 0 ? <p className={NOTE}>{plural(view.more, "more isn’t", "more aren’t")} listed here.</p> : null}
          {view.truncated ? <p className={NOTE}>The tool stopped listing early, so there may be more.</p> : null}
        </Labelled>
      );
    case "matches":
      return (
        <Labelled label="Matches" aside={view.base ? `in ${view.base}` : undefined} copy={view.lines.length ? { text: matchesText(view.lines), what: "matches" } : undefined}>
          {view.lines.length ? (
            <pre className={cn(BOX, "break-words whitespace-pre-wrap")} data-matches>
              {view.lines.map((parts, i) => (
                <Fragment key={i}>
                  {i ? "\n" : null}
                  {parts.map((p, j) =>
                    p.hit ? (
                      <mark key={j} className="rounded-sm bg-active-soft text-active-soft-foreground">
                        {p.text}
                      </mark>
                    ) : (
                      <Fragment key={j}>{p.text}</Fragment>
                    ),
                  )}
                </Fragment>
              ))}
            </pre>
          ) : (
            <p className={NOTE}>No matches.</p>
          )}
        </Labelled>
      );
    case "page":
      return (
        <Labelled label="Answer" aside={[view.status, view.size].filter(Boolean).join(" · ") || undefined}>
          {view.answer ? (
            <div className={PROSE} data-page-answer>
              <Markdown text={view.answer} />
            </div>
          ) : (
            <p className={NOTE}>No answer recorded.</p>
          )}
        </Labelled>
      );
    case "links":
      return (
        <Labelled label={view.links.length ? plural(view.links.length, "result", "results") : "No results"}>
          {view.links.length ? (
            <ul className="flex flex-col gap-1" data-links>
              {view.links.map((l) => (
                <li key={l.url} className="flex flex-wrap items-baseline gap-x-2 text-sm">
                  <WebLink url={l.url} className="break-words">
                    {l.title}
                  </WebLink>
                  <span className="font-mono text-xs break-all text-muted-foreground">{l.host}</span>
                </li>
              ))}
            </ul>
          ) : null}
          {view.notes.map((n, i) => (
            <div key={i} className={PROSE} data-search-note>
              <Markdown text={n} />
            </div>
          ))}
        </Labelled>
      );
    case "report":
      return (
        <Labelled label="Report" aside={view.stats}>
          <div className={PROSE} data-agent-report>
            <Markdown text={view.text} />
          </div>
        </Labelled>
      );
    case "fields":
      return (
        <Labelled label="Output">
          <Fields fields={view.fields} />
        </Labelled>
      );
    case "note":
      return (
        <p className={NOTE} data-output-note>
          {view.text}
        </p>
      );
    case "none":
      return null;
  }
}
