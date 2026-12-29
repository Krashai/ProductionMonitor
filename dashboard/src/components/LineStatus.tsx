'use client';

import { Unplug } from 'lucide-react';
import { StatusBadge } from './StatusBadge';
import { useLineStaleness } from '@/hooks/useLineStaleness';

interface Props {
  status: boolean | undefined;
  isOnline: boolean;
  lastSeenAt: string | null;
}

/** Status w nagłówku strony linii. Bez łączności nie pokazuje ostatniego znanego stanu. */
export function LineStatus({ status, isOnline, lastSeenAt }: Props) {
  const isStale = useLineStaleness(lastSeenAt);
  const isOffline = !isOnline || isStale;

  return (
    <>
      <StatusBadge status={isOffline ? undefined : status} className="py-1 px-3 text-[10px]" />
      {isOffline && (
        <span className="flex items-center gap-1.5 text-rose-500 text-[10px] font-black uppercase tracking-widest">
          <Unplug size={12} className="shrink-0" />
          Brak połączenia
        </span>
      )}
    </>
  );
}
