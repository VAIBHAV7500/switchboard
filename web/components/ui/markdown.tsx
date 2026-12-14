import { memo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { codeBlockOf } from "../../lib/code-block";
import { cn } from "../../lib/utils";
import { CodeBlock } from "./code-block";

const COMPONENTS: Components = {
  a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer noopener" />,
  // A fenced block, with Copy (and drawn, for mermaid). Inline code stays a plain <code>.
  pre: ({ node, children }) => <CodeBlock {...codeBlockOf(node)}>{children}</CodeBlock>,
};

/**
 * Renders Claude's markdown. Raw HTML is never rendered, so transcript text can't inject markup; a mermaid diagram's
 * SVG comes from mermaid in strict mode, which sanitises it (web/lib/mermaid.ts).
 */
const DOCUMENT_COMPONENTS: Components = {
  ...COMPONENTS,
  a: ({ node: _node, href, children, ...props }) =>
    href && /^https?:\/\//i.test(href) ? <a {...props} href={href} target="_blank" rel="noreferrer noopener">{children}</a> : <span>{children}</span>,
  img: ({ alt }) => <span className="italic text-muted-foreground" data-image-omitted>{alt || "Image"} (image not shown)</span>,
};

export const Markdown = memo(function Markdown({ text, className, variant = "message" }: { text: string; className?: string; variant?: "message" | "document" }) {
  return (
    <div
      className={cn(
        "flex max-w-[75ch] flex-col gap-2 text-sm break-words",
        "[&_h1]:text-base [&_h1]:font-semibold [&_h2]:text-sm [&_h2]:font-semibold [&_h3]:text-sm [&_h3]:font-medium",
        "[&_ul]:list-disc [&_ol]:list-decimal [&_ul,&_ol]:flex [&_ul,&_ol]:flex-col [&_ul,&_ol]:gap-1 [&_ul,&_ol]:pl-5",
        "[&_a]:underline [&_a]:underline-offset-2 [&_strong]:font-semibold",
        "[&_:not(pre)>code]:rounded [&_:not(pre)>code]:bg-muted [&_:not(pre)>code]:px-1 [&_:not(pre)>code]:font-mono [&_:not(pre)>code]:text-xs",
        "[&_blockquote]:border-l-2 [&_blockquote]:pl-3 [&_blockquote]:text-muted-foreground",
        "[&_table]:block [&_table]:overflow-auto [&_table]:text-xs [&_th,&_td]:border [&_th,&_td]:px-2 [&_th,&_td]:py-1 [&_th]:text-left [&_th]:font-medium",
        "[&_hr]:border-border",
        variant === "document" && "max-w-[70ch] gap-4 text-base leading-relaxed [&_p]:text-pretty [&_h1]:mt-6 [&_h1]:text-xl [&_h1]:font-semibold [&_h2]:mt-5 [&_h2]:text-lg [&_h2]:font-semibold [&_h3]:mt-4 [&_h3]:text-base [&_h3]:font-semibold [&_h4]:mt-4 [&_h5]:mt-4 [&_h6]:mt-4 [&_h4]:text-sm [&_h5]:text-sm [&_h6]:text-sm [&_h4]:font-semibold [&_h5]:font-semibold [&_h6]:font-semibold [&_:is(h1,h2,h3,h4,h5,h6):first-child]:mt-0",
        className,
      )}
    >
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={variant === "document" ? DOCUMENT_COMPONENTS : COMPONENTS}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
