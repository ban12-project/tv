"use client";

import React from "react";
import Link from "@/components/link";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import type { MenuNode } from "./index";

export function MobileMenu({
  nodes,
  children,
  openLabel,
}: {
  nodes: MenuNode[];
  children?: React.ReactNode;
  openLabel: string;
}) {
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            className="md:hidden text-foreground hover:bg-accent group"
            aria-label={openLabel}
          />
        }
      >
        <div className="flex flex-col justify-center items-center w-full h-full pointer-events-none before:bg-current before:w-8.25 before:h-0.5 before:transition-transform before:duration-150 before:block before:scale-75 after:bg-current after:w-8.25 after:h-0.5 after:transition-transform after:duration-150 after:block after:scale-75 group-data-closed:before:-translate-y-1 group-data-closed:before:rotate-0 group-data-open:before:translate-y-px group-data-open:before:rotate-45 group-data-closed:after:translate-y-1 group-data-closed:after:rotate-0 group-data-open:after:-translate-y-px group-data-open:after:-rotate-45" />
      </PopoverTrigger>
      <PopoverContent className="w-(--available-width) h-(--available-height) max-w-none rounded-none ring-0 bg-background/95 backdrop-blur-2xl border-none p-6 shadow-none overflow-auto">
        <div className="flex flex-col gap-6 w-full">
          {nodes.map((node) => (
            <div
              key={node.href || node.title}
              className="flex flex-col text-center"
            >
              {node.href ? (
                <PopoverClose render={<Link href={node.href} />}>
                  <h3 className="px-4 py-3 hover:bg-accent active:scale-[0.98] rounded-2xl text-2xl font-semibold text-foreground transition-transform">
                    {node.title}
                  </h3>
                </PopoverClose>
              ) : (
                <h3 className="px-4 py-3 text-2xl font-semibold text-foreground">
                  {node.title}
                </h3>
              )}

              {node.children && node.children.length > 0 && (
                <div className="mt-2 flex flex-wrap justify-center gap-2">
                  {node.children.map((child) =>
                    child.href ? (
                      <PopoverClose
                        key={child.href || child.title}
                        render={
                          <Link
                            href={child.href}
                            className="px-4 py-2 hover:bg-accent active:scale-[0.98] rounded-xl text-lg text-muted-foreground hover:text-foreground transition-all bg-secondary"
                          />
                        }
                      >
                        {child.title}
                      </PopoverClose>
                    ) : (
                      <span
                        key={child.title}
                        className="px-4 py-2 rounded-xl text-lg text-muted-foreground bg-secondary"
                      >
                        {child.title}
                      </span>
                    ),
                  )}
                </div>
              )}
            </div>
          ))}
          {React.Children.map(children, (child, index) => (
            <div
              key={
                React.isValidElement(child) && child.key
                  ? child.key
                  : `mobile-extra-${index}`
              }
              className="flex flex-col items-center"
            >
              {child}
            </div>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}
