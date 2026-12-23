import type { WindowCacheUsage, WindowMedia } from './cache-limits.types';
import type { PerformanceSample } from '@/shared/runtime/performance';

export interface PerformanceBatch {
  media?: WindowMedia;
  samples: PerformanceSample[];
  overwritten: number;
  environment: {
    instance: string;
    version: string;
    width: number;
    height: number;
    dpr: number;
    caches: WindowCacheUsage;
    supported: readonly string[];
  };
}
export interface PerformanceMonitorStatus {
  enabled: boolean;
  records: number;
  overwritten: number;
  startedAt: number;
  path: string;
  traceAvailable: boolean;
  traceState: 'idle' | 'starting' | 'recording' | 'finishing' | 'ready' | 'failed';
  traceSeconds: number;
  traceStartedAt: number;
  traceError: string;
}
