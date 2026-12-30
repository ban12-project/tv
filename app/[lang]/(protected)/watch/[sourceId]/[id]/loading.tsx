import { Skeleton } from "@/components/ui/skeleton";

export default function Loading() {
  return (
    <main className="mx-auto w-full max-w-5xl px-5 py-8 sm:px-8 sm:py-14">
      <article className="grid grid-cols-[minmax(0,32%)_1fr] items-start gap-x-5 gap-y-6 sm:grid-cols-[15rem_1fr] sm:gap-x-10">
        <Skeleton className="aspect-2/3 w-full rounded-xl sm:row-span-2" />
        <div className="min-w-0 space-y-4 self-center sm:self-end">
          <div className="flex flex-wrap gap-x-3 gap-y-1">
            <Skeleton className="h-4 w-12" />
            <Skeleton className="h-4 w-16" />
          </div>
          <Skeleton className="h-8 w-3/4 sm:h-12" />
          <Skeleton className="h-10 w-36 rounded-md" />
        </div>
        <div className="col-span-full min-w-0 space-y-5 sm:col-span-1">
          <div className="space-y-2">
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-2/3" />
          </div>
          <div className="grid grid-cols-[auto_1fr] gap-x-5 gap-y-2">
            <Skeleton className="h-4 w-12" />
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-4 w-12" />
            <Skeleton className="h-4 w-48" />
          </div>
        </div>
      </article>
    </main>
  );
}
