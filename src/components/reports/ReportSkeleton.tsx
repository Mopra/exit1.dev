import { Skeleton } from '@/components/ui/skeleton';
import './reports.css';
import './trend.css';
import './hero.css';

/** The page before its numbers, in the shape they will have. */
export function ReportSkeleton({ solo, rows }: { solo: boolean; rows: number }) {
  return (
    <div role="status" aria-label="Loading your report" className="space-y-6">
      <div className="screen rh">
        <Skeleton className="h-3.5 w-48" />
        <div className="rh-say space-y-3">
          <Skeleton className="h-8 w-full max-w-2xl sm:h-9" />
          {!solo && <Skeleton className="h-8 w-2/3 max-w-md sm:h-9" />}
          <Skeleton className="h-5 w-4/5 max-w-lg" />
        </div>
        <Skeleton className="mt-8 h-2.5 w-full" />
        <div className="rh-stats">
          <div className="kp">
            {Array.from({ length: 5 }, (_, i) => (
              <div key={i} className="kp-one space-y-3">
                <Skeleton className="h-3.5 w-20" />
                <Skeleton className="h-8 w-24" />
                <Skeleton className="h-8 w-full" />
              </div>
            ))}
          </div>
        </div>
      </div>
      <div className="rp-card">
        <Skeleton className="mb-6 h-6 w-32" />
        <Skeleton className="h-96 w-full" />
      </div>
      <div className="rp-card">
        <Skeleton className="mb-6 h-6 w-32" />
        {solo ? (
          <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_300px] lg:gap-14">
            <div className="space-y-1.5">
              {Array.from({ length: 5 }, (_, i) => <Skeleton key={i} className="h-12 w-full sm:h-14" />)}
            </div>
            <div className="space-y-3">
              <Skeleton className="h-18 w-28" />
              <Skeleton className="h-5 w-44" />
              <Skeleton className="h-10 w-full" />
            </div>
          </div>
        ) : (
          Array.from({ length: rows }, (_, i) => (
            <div key={i} className="grid min-h-14 grid-cols-[minmax(0,1fr)_5rem] items-center gap-x-4 gap-y-2 border-t py-2 sm:grid-cols-[190px_minmax(0,1fr)_110px] lg:grid-cols-[272px_minmax(0,1fr)_120px] lg:gap-x-6">
              <div className="space-y-1.5">
                <Skeleton className="h-4 w-32" />
                <Skeleton className="h-3 w-24" />
              </div>
              <Skeleton className="order-last col-span-2 h-[26px] w-full sm:order-none sm:col-span-1" />
              <Skeleton className="ml-auto h-4 w-16" />
            </div>
          ))
        )}
      </div>
    </div>
  );
}
