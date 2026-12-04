import { DEMO_SAMPLES } from "../demo";

interface Props {
  selectedId: string | null;
  onSelect: (id: string) => void;
}

export function SamplePicker({ selectedId, onSelect }: Props) {
  return (
    <nav className="list" aria-label="Demo samples">
      <h2 className="list-title">Demo samples</h2>
      <ul>
        {DEMO_SAMPLES.map((s) => (
          <li key={s.id}>
            <button
              type="button"
              className="item"
              aria-current={s.id === selectedId ? "true" : undefined}
              onClick={() => onSelect(s.id)}
            >
              <span className="item-title">{s.title}</span>
              <span className="item-blurb">{s.blurb}</span>
            </button>
          </li>
        ))}
      </ul>
    </nav>
  );
}
