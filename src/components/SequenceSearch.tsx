import { useState, type FormEvent } from 'react';
import { Search, X } from 'lucide-react';

interface SequenceSearchProps {
  onSearchSequence: (sequence: string) => void;
  lastError?: string | null;
  onClearError: () => void;
}

export function SequenceSearch({
  onSearchSequence,
  lastError,
  onClearError,
}: SequenceSearchProps) {
  const [value, setValue] = useState('');

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    onSearchSequence(value);
  };

  const handleClear = () => {
    setValue('');
    onClearError();
  };

  return (
    <div className="shrink-0 border-b border-white/[0.08] bg-[#13161C] px-3 py-2.5">
      <label
        htmlFor="sequence-query"
        className="mb-1.5 block text-[11px] font-medium text-[#8F98AB]"
      >
        Buscar secuencia
      </label>
      <form onSubmit={handleSubmit} className="flex items-center gap-1.5">
        <div className="relative min-w-0 flex-1">
          <Search
            className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#6E778A]"
            aria-hidden="true"
          />
          <input
            id="sequence-query"
            type="text"
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              if (lastError) onClearError();
            }}
            placeholder="1. c4 e5 2. Nc3 Nf6"
            spellCheck={false}
            autoComplete="off"
            className="w-full rounded border border-white/[0.1] bg-[#0F1115] py-1.5 pl-8 pr-6 font-mono text-[12px] text-[#ECEEF2] placeholder:font-sans placeholder:text-[#5E6778] focus:border-[#C9A462]/70 focus:outline-none focus:ring-1 focus:ring-[#C9A462]/40"
          />
          {value && (
            <button
              type="button"
              onClick={handleClear}
              aria-label="Limpiar secuencia"
              className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[#6E778A] hover:text-[#ECEEF2]"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
        <button
          type="submit"
          className="shrink-0 whitespace-nowrap rounded border border-white/[0.12] bg-[#1D212A] px-2.5 py-1.5 text-[11.5px] font-medium text-[#ECEEF2] transition-colors hover:border-[#C9A462]/50 hover:bg-[#252A36] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9A462]/60"
        >
          Ir
        </button>
      </form>
      {lastError && (
        <p className="mt-1.5 text-[11.5px] leading-snug text-[#D98C5F]" role="alert">
          {lastError}
        </p>
      )}
    </div>
  );
}
