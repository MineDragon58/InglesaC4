import type { ReactNode } from 'react';
import { BookOpen, Database, Upload } from 'lucide-react';
import type { AppView } from '../types/database';

type LibraryTab = 'library' | 'sources' | 'import';

interface LibraryHubViewProps {
  activeTab: LibraryTab;
  onChangeTab: (view: AppView) => void;
  children: ReactNode;
}

const TABS: Array<{ id: LibraryTab; label: string; icon: typeof BookOpen }> = [
  { id: 'library', label: 'Biblioteca de Marin', icon: BookOpen },
  { id: 'sources', label: 'Fuentes', icon: Database },
  { id: 'import', label: 'Importar PGN', icon: Upload },
];

export function LibraryHubView({ activeTab, onChangeTab, children }: LibraryHubViewProps) {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[#0F1115]">
      <div className="shrink-0 border-b border-white/[0.08] bg-[#13161C] px-5 lg:px-8 max-md:px-3">
        <div
          role="tablist"
          aria-label="Secciones de biblioteca e importación"
          className="mx-auto flex max-w-[1400px] items-center gap-6 overflow-x-auto max-md:gap-4"
        >
          {TABS.map((tab) => {
            const Icon = tab.icon;
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                role="tab"
                type="button"
                aria-selected={isActive}
                onClick={() => onChangeTab(tab.id)}
                className={`relative inline-flex shrink-0 items-center gap-2 whitespace-nowrap py-3 text-[13px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9A462]/60 ${
                  isActive ? 'text-[#ECEEF2]' : 'text-[#8F98AB] hover:text-[#D4D9E4]'
                }`}
              >
                <Icon
                  className={`h-3.5 w-3.5 ${isActive ? 'text-[#C9A462]' : 'text-[#6E778A]'}`}
                  aria-hidden="true"
                />
                <span>{tab.label}</span>
                {isActive && (
                  <span
                    aria-hidden="true"
                    className="absolute inset-x-0 bottom-0 h-[1.5px] bg-[#C9A462]"
                  />
                )}
              </button>
            );
          })}
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{children}</div>
    </div>
  );
}
