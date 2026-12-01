import { useId, useState, type ReactNode } from "react";
import { CircleHelp } from "lucide-react";

export function InfoTooltip({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  return <span className="criterion-help" onBlur={(event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) setExpanded(false);
  }}>
    <button type="button" aria-label={label} aria-describedby={id} aria-expanded={expanded}
      onClick={() => setExpanded((value) => !value)}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          setExpanded(false);
          event.currentTarget.blur();
        }
      }}>
      <CircleHelp size={15} aria-hidden="true" />
    </button>
    <span id={id} role="tooltip" className={expanded ? "is-open" : ""}>{children}</span>
  </span>;
}
