import { useEffect, useRef, useState } from 'react';

// Pulled from the tabflow.tech site design tokens so the modal matches the brand.
const FONT = "'Inter', system-ui, sans-serif";
const PRIMARY = '#3b82f6';
const PRIMARY_HOVER = '#2563eb';
const TEXT = '#e2e8f0';
const TEXT_SECONDARY = '#94a3b8';
const BORDER = 'rgba(255,255,255,0.07)';
const CARD = 'rgba(255,255,255,0.035)';

const COLORS: Array<{ name: string; hex: string }> = [
  { name: 'blue', hex: '#8ab4f8' },
  { name: 'cyan', hex: '#78d9ec' },
  { name: 'green', hex: '#81c995' },
  { name: 'yellow', hex: '#fdd663' },
  { name: 'orange', hex: '#fcad70' },
  { name: 'red', hex: '#f28b82' },
  { name: 'pink', hex: '#ff8bcb' },
  { name: 'purple', hex: '#c58af9' },
  { name: 'grey', hex: '#9aa0a6' },
];

interface GroupEditorProps {
  heading: string;
  subheading?: string;
  initialName: string;
  initialColor: string;
  saveLabel?: string;
  onSave: (data: { name: string; color: string }) => void;
  onCancel: () => void;
}

export function GroupEditor({
  heading,
  subheading,
  initialName,
  initialColor,
  saveLabel = 'Save',
  onSave,
  onCancel,
}: GroupEditorProps) {
  const [name, setName] = useState(initialName);
  const [color, setColor] = useState(initialColor || 'blue');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [onCancel]);

  const trySave = () => {
    onSave({ name: name.trim(), color });
  };

  return (
    <div
      className="absolute inset-0 flex items-center justify-center"
      style={{
        zIndex: 100,
        background: 'rgba(8,8,14,0.62)',
        fontFamily: FONT,
        letterSpacing: '-0.01em',
      }}
      onClick={onCancel}
    >
      <div
        className="flex flex-col gap-3.5"
        style={{
          width: 470,
          padding: 20,
          background: '#0e0e18',
          border: `1px solid ${BORDER}`,
          borderRadius: 16,
          boxShadow: '0 4px 30px rgba(0,0,0,0.3), 0 0 0 1px rgba(255,255,255,0.07)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex flex-col gap-1">
          <div style={{ fontSize: 14, fontWeight: 600, fontStyle: 'italic', textTransform: 'uppercase', letterSpacing: '0.04em', color: TEXT }}>{heading}</div>
          {subheading && (
            <div style={{ fontSize: 12, color: TEXT_SECONDARY, lineHeight: 1.45, whiteSpace: 'nowrap' }}>{subheading}</div>
          )}
        </div>

        <input
          ref={inputRef}
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              trySave();
            }
          }}
          placeholder="Group name"
          style={{
            background: CARD,
            border: `1.5px solid ${BORDER}`,
            borderRadius: 10,
            color: TEXT,
            fontFamily: FONT,
            fontSize: 13,
            letterSpacing: '-0.01em',
            padding: '9px 12px',
            outline: 'none',
            transition: 'border-color .2s ease, box-shadow .2s ease',
          }}
          onFocus={(e) => {
            e.currentTarget.style.borderColor = PRIMARY;
            e.currentTarget.style.boxShadow = `0 0 0 1px ${PRIMARY}`;
          }}
          onBlur={(e) => {
            e.currentTarget.style.borderColor = BORDER;
            e.currentTarget.style.boxShadow = 'none';
          }}
        />

        <div className="flex items-center gap-2">
          {COLORS.map((c) => {
            const selected = color === c.name;
            return (
              <button
                key={c.name}
                onClick={() => setColor(c.name)}
                title={c.name}
                className="rounded-full shrink-0"
                style={{
                  width: 18,
                  height: 18,
                  background: c.hex,
                  border: selected ? `2px solid ${PRIMARY}` : '1px solid rgba(0,0,0,0.25)',
                  boxShadow: selected ? `0 0 0 2px rgba(59,130,246,0.35)` : 'none',
                  outline: 'none',
                  cursor: 'pointer',
                  transition: 'border-color .15s ease, box-shadow .15s ease',
                }}
              />
            );
          })}
        </div>

        <div className="flex items-center justify-end gap-2.5 mt-0.5">
          <button
            onClick={onCancel}
            style={{
              padding: '9px 18px',
              borderRadius: 10,
              fontFamily: FONT,
              fontSize: 13,
              fontWeight: 600,
              letterSpacing: '-0.01em',
              background: CARD,
              border: `1.5px solid ${BORDER}`,
              color: TEXT,
              cursor: 'pointer',
              transition: 'all .2s ease',
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.borderColor = PRIMARY;
              e.currentTarget.style.color = PRIMARY;
              e.currentTarget.style.background = 'rgba(59,130,246,0.06)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.borderColor = BORDER;
              e.currentTarget.style.color = TEXT;
              e.currentTarget.style.background = CARD;
            }}
          >
            Cancel
          </button>
          <button
            onClick={trySave}
            style={{
              padding: '9px 18px',
              borderRadius: 10,
              fontFamily: FONT,
              fontSize: 13,
              fontWeight: 600,
              letterSpacing: '-0.01em',
              background: PRIMARY,
              border: 'none',
              color: '#fff',
              cursor: 'pointer',
              transition: 'background .2s ease',
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.background = PRIMARY_HOVER;
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = PRIMARY;
            }}
          >
            {saveLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
