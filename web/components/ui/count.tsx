/** How many there are, beside a section's heading ("Artifacts 9"). Screen readers hear "Artifacts (9)". */
export function Count({ n }: { n: number }) {
  return (
    <span className="rounded-full bg-muted px-1.5 text-xs font-normal text-muted-foreground tabular-nums" data-count={n}>
      <span className="sr-only">(</span>
      {n}
      <span className="sr-only">)</span>
    </span>
  );
}
