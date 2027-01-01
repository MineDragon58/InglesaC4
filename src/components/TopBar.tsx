import { Library } from 'lucide-react';
import type { AppView } from '../types/database';

interface TopBarProps {
  activeView: AppView;
  onChangeView: (view: AppView) => void;
}

export function TopBar({ activeView, onChangeView }: TopBarProps) {
  const navItems: Array<{ id: AppView; label: string }> = [
    { id: 'study', label: 'Estudio' },
    { id: 'search', label: 'Repertorio' },
    { id: 'train', label: 'Entrenar' },
    { id: 'practice', label: 'Practicar' },
    { id: 'my-games', label: 'Mis partidas' },
  ];

  const isLibraryActive =
    activeView === 'library' || activeView === 'sources' || activeView === 'import';

  return (
    <header className="flex h-14 shrink-0 items-center justify-between gap-8 border-b border-white/[0.08] bg-[#12151B] px-5 max-md:max-w-full max-md:gap-2 max-md:overflow-hidden max-md:px-3 lg:px-7">
      <button
        type="button"
        onClick={() => onChangeView('home')}
        title="Volver a Tu Repertorio"
        className="whitespace-nowrap shrink-0 font-serif text-[19px] font-semibold tracking-tight text-[#ECEEF2] transition-opacity hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9A462]/60 max-md:min-w-0 max-md:flex-1 max-md:truncate max-md:text-left max-md:text-[15px]"
      >
        English Opening Database
      </button>

      <nav aria-label="Navegación principal" className="hidden sm:flex items-center gap-8">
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
          onClick={() => onChangeView(isLibraryActive ? activeView : 'library')}
          className={`inline-flex items-center gap-2 whitespace-nowrap shrink-0 rounded-md border px-3 py-1.5 text-[12.5px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9A462]/70 ${
            isLibraryActive
              ? 'border-[#C9A462]/50 bg-[#C9A462]/14 text-[#F4EBD7]'
              : 'border-white/[0.12] bg-[#161920] text-[#C8D0DF] hover:border-white/[0.22] hover:bg-[#1D212A] hover:text-[#ECEEF2]'
          }`}
        >
          <Library className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="hidden sm:inline">Biblioteca / Importar</span>
          <span className="sm:hidden">Biblioteca</span>
        </button>
      </div>
    </header>
  );
}
