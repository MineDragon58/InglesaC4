import type { AppView } from '../types/database';
import { Upload } from 'lucide-react';

interface TopBarProps {
  activeView: AppView;
  onChangeView: (view: AppView) => void;
  onOpenImport: () => void;
}

export function TopBar({ activeView, onChangeView, onOpenImport }: TopBarProps) {
  const navItems: Array<{ id: AppView; label: string }> = [
    { id: 'study', label: 'Estudio' },
    { id: 'library', label: 'Biblioteca de Marin' },
    { id: 'sources', label: 'Fuentes' },
    { id: 'import', label: 'Importar PGN' },
  ];

  return (
    <header className="flex h-14 shrink-0 items-center justify-between gap-8 border-b border-white/[0.08] bg-[#12151B] px-5 lg:px-6">
      <button
        type="button"
        onClick={() => onChangeView('study')}
        className="whitespace-nowrap shrink-0 font-serif text-[19px] font-semibold tracking-tight text-[#ECEEF2] transition-opacity hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9A462]/60"
      >
        English Opening Database
      </button>

      <nav aria-label="Navegación principal" className="hidden sm:flex items-center gap-7">
        {navItems.map((item) => {
          const isActive = activeView === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onChangeView(item.id)}
              className={`relative whitespace-nowrap shrink-0 py-4 text-[13.5px] font-medium tracking-[0.01em] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9A462]/60 ${
                isActive ? 'text-[#ECEEF2]' : 'text-[#8F98AB] hover:text-[#D4D9E4]'
              }`}
            >
              {item.label}
              {isActive && (
                <span
                  aria-hidden="true"
                  className="absolute inset-x-0 bottom-0 h-[1.5px] bg-[#C9A462]"
                />
              )}
            </button>
          );
        })}
      </nav>

      <div className="flex items-center shrink-0">
        <button
          type="button"
          onClick={onOpenImport}
          className="inline-flex items-center gap-2 whitespace-nowrap shrink-0 rounded-md bg-[#C9A462] px-3.5 py-1.5 text-[13px] font-semibold text-[#111317] transition-colors hover:bg-[#D8B779] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9A462]/80"
        >
          <Upload className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Cargar PGN</span>
        </button>
      </div>
    </header>
  );
}
