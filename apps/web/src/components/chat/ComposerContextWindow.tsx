import { Button } from "../ui/button";
import { memo, useState } from "react";
import { useGT } from "gt-react";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { composerFloatingLayerProps } from "./composerEventScope";
import { contextWindowPercentage } from "@t3tools/shared/threadContextUsage";

export const ComposerContextWindow = memo(function ComposerContextWindow({
  usedTokens,
  maxTokens,
}: {
  usedTokens: number;
  maxTokens: number | null;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const [open, setOpen] = useState(false);
  const raw = contextWindowPercentage(usedTokens, maxTokens);
  const percent = raw === null ? null : Math.round(raw);
  const tone =
    percent === null
      ? "text-muted-foreground/50"
      : percent >= 90
        ? "text-error-foreground"
        : percent >= 80
          ? "text-warning-foreground"
          : "text-muted-foreground";
  const title = gt`Context window`;
  const used = formatContextWindowTokens(usedTokens, locale);
  const full = percent === null ? null : gt`${{ percent }}% full`;
  const count =
    percent === null
      ? gt`${{ usedTokens: used }} tokens used`
      : gt`${{ used }} / ${{ max: formatContextWindowTokens(maxTokens, locale) }} tokens used`;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        type="button"
        data-composer-context-window=""
        aria-label={[title, full, count].filter(Boolean).join(", ")}
        openOnHover
        onFocus={(event) => {
          if (event.currentTarget.matches(":focus-visible")) setOpen(true);
        }}
        onBlur={() => setOpen(false)}
        render={<Button size="icon-xs" variant="ghost-muted" className="shrink-0" />}
      >
        <svg
          className={tone}
          width="16"
          height="16"
          viewBox="0 0 16 16"
          aria-hidden="true"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
        >
          <circle cx="8" cy="8" r="6" opacity={percent === null ? 1 : 0.25} />
          {percent !== null && (
            <circle
              cx="8"
              cy="8"
              r="6"
              pathLength="100"
              strokeDasharray={`${percent} 100`}
              transform="rotate(-90 8 8)"
            />
          )}
        </svg>
      </PopoverTrigger>
      <PopoverPopup
        {...composerFloatingLayerProps}
        aria-label={title}
        initialFocus={false}
        finalFocus={false}
        side="top"
        tooltipStyle
        padding="compact"
      >
        <div className="space-y-1 whitespace-nowrap">
          <div className="font-medium">{title}</div>
          {full && <div className={tone}>{full}</div>}
          <div className="text-muted-foreground">{count}</div>
        </div>
      </PopoverPopup>
    </Popover>
  );
});
