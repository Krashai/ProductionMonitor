import Link from 'next/link';
import { ArrowLeft, BarChart3 } from 'lucide-react';
import { ReportingDashboard } from '@/components/ReportingDashboard';
import { reportsEnabled } from '@/lib/reporting/enabled';

export const dynamic = 'force-dynamic';

export default function ReportingPage() {
  if (reportsEnabled()) return <ReportingDashboard />;

  // Zwykła strona zamiast przekierowania: update.sh oczekuje tu kodu 200.
  return (
    <main className="min-h-screen bg-slate-50/30 flex flex-col items-center justify-center gap-6 px-6 text-center">
      <BarChart3 className="text-slate-300" size={48} aria-hidden="true" />
      <div>
        <h1 className="text-3xl font-black tracking-tighter uppercase text-slate-900">
          Raporty są tymczasowo wyłączone
        </h1>
        <p className="mt-3 text-slate-500">Stan linii i plan produkcji działają bez zmian.</p>
      </div>
      <Link
        href="/"
        className="flex items-center gap-2 text-xs font-bold uppercase tracking-widest text-slate-500 hover:text-slate-900 transition-colors"
      >
        <ArrowLeft size={18} aria-hidden="true" />
        Wróć do monitora
      </Link>
    </main>
  );
}
