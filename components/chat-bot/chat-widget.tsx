"use client";

import { lazy, Suspense, useState } from "react";
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer";
import type { Messages } from "@/get-dictionary";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useChatStore } from "@/lib/store/chat-store";
import { cn } from "@/lib/utils";

const ChatInterface = lazy(() =>
  import("./chat-interface").then((module) => ({
    default: module.ChatInterface,
  })),
);

export function ChatWidget({
  className,
  dictionary,
  ...props
}: React.ComponentProps<"aside"> & {
  dictionary: Messages;
}) {
  const isDesktop = useMediaQuery("(min-width: 1024px)");
  const { isOpen, setOpen } = useChatStore();
  const [hasOpened, setHasOpened] = useState(isOpen);
  if (isOpen && !hasOpened) setHasOpened(true);

  const chat = hasOpened ? (
    <Suspense fallback={<p role="status">{dictionary.common.loading}</p>}>
      <ChatInterface isDesktop={isDesktop} dictionary={dictionary} />
    </Suspense>
  ) : null;

  if (isDesktop) {
    return (
      <aside
        {...props}
        className={cn(
          "shrink-0 z-100 sticky h-screen top-0 right-0 border-l border-border transition-[width] ease-in-out duration-250 overflow-hidden bg-background",
          isOpen ? "w-100" : "w-0",
          className,
        )}
      >
        {chat}
      </aside>
    );
  }

  return (
    <Drawer open={isOpen} onOpenChange={setOpen} swipeDirection="down">
      <DrawerContent className="h-full border-t border-border bg-background">
        <DrawerHeader className="sr-only">
          <DrawerTitle>{dictionary.chat["drawer-title"]}</DrawerTitle>
          <DrawerDescription>
            {dictionary.chat["drawer-description"]}
          </DrawerDescription>
        </DrawerHeader>
        <div className="min-h-0 flex-1 overflow-hidden">{chat}</div>
      </DrawerContent>
    </Drawer>
  );
}
