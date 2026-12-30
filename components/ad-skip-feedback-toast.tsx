"use client";

import { MessageSquareWarning } from "lucide-react";
import * as React from "react";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover";
import { toast } from "@/components/ui/toast";
import type { Messages } from "@/get-dictionary";
import type { AdSkipFeedbackPayload } from "@/lib/player/ad-feedback";
import { cn, formatTime } from "@/lib/utils";

const AD_FEEDBACK_TOAST_DURATION_MS = 5000;

async function submitAdSkipFeedback(payload: AdSkipFeedbackPayload) {
  const response = await fetch("/api/ad-feedback", {
    body: JSON.stringify(payload),
    headers: {
      "Content-Type": "application/json",
    },
    method: "POST",
  });

  if (!response.ok) {
    throw new Error(`Feedback failed: ${response.status}`);
  }
}

export function AdSkipFeedbackPopover({
  dictionary,
  payloads,
}: {
  dictionary: Messages;
  payloads: AdSkipFeedbackPayload[];
}) {
  const [open, setOpen] = React.useState(false);
  const [submittingKey, setSubmittingKey] = React.useState<string | null>(null);
  const t = dictionary.watch["ad-feedback"];

  const handleSubmit = async (payload: AdSkipFeedbackPayload, key: string) => {
    if (submittingKey) return;
    setSubmittingKey(key);
    const toastId = toast.loading(t.submitting);

    try {
      await submitAdSkipFeedback(payload);
      toast.update(toastId, {
        title: t.success,
        type: "success",
        duration: AD_FEEDBACK_TOAST_DURATION_MS,
      });
      setOpen(false);
    } catch (error) {
      console.error(
        "[AdSkipFeedbackPopover] Failed to submit feedback:",
        error,
      );
      toast.update(toastId, {
        title: t.error,
        type: "error",
        duration: AD_FEEDBACK_TOAST_DURATION_MS,
      });
    } finally {
      setSubmittingKey(null);
    }
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            className="rounded-full text-muted-foreground hover:text-foreground"
            title={t.button}
          />
        }
      >
        <MessageSquareWarning />
        <span className="sr-only">{t.button}</span>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="center"
        className="w-80 max-w-[calc(100vw-2rem)]"
      >
        <PopoverHeader>
          <PopoverTitle>
            {payloads.length === 0 ? t.empty : t.title}
          </PopoverTitle>
          <PopoverDescription>
            {payloads.length === 0
              ? t["empty-description"]
              : t["list-description"]}
          </PopoverDescription>
        </PopoverHeader>
        {payloads.length > 0 && (
          <div className="flex max-h-56 flex-col gap-1.5 overflow-y-auto pt-1">
            {payloads.map((payload, index) => {
              const key = `${payload.snapshot.createdAt}:${payload.snapshot.seek.from}:${payload.snapshot.seek.to}`;
              const isSubmitting = submittingKey === key;
              return (
                <button
                  key={key}
                  type="button"
                  disabled={submittingKey !== null}
                  onClick={() => void handleSubmit(payload, key)}
                  className={cn(
                    "rounded-md border border-border px-3 py-2 text-left text-xs transition-colors",
                    "hover:bg-accent hover:text-accent-foreground disabled:opacity-50",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  )}
                >
                  <span className="block font-medium">
                    {isSubmitting
                      ? t.submitting
                      : t["range-label"].replace("{index}", String(index + 1))}
                  </span>
                  <span className="text-muted-foreground tabular-nums">
                    {formatTime(payload.snapshot.seek.from)} {"->"}{" "}
                    {formatTime(payload.snapshot.seek.to)}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
