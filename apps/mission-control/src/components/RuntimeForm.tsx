import { useState } from "react";
import { isValidOrderId } from "../runtime";

interface Props {
  initialOrder: string;
  onOpen: (orderId: string) => void;
}

export function RuntimeForm({ onOpen, initialOrder }: Props) {
  const [value, setValue] = useState(initialOrder);
  const [error, setError] = useState<string | null>(null);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const id = value.trim();
    if (!isValidOrderId(id)) {
      setError("Use 1 to 64 letters, digits, hyphens or underscores.");
      return;
    }
    setError(null);
    onOpen(id);
  }

  return (
    <form className="runtime-form" onSubmit={submit} noValidate>
      <h2 className="list-title">Runtime order</h2>
      <label htmlFor="order-id">Order ID</label>
      <div className="runtime-row">
        <input
          id="order-id"
          name="order-id"
          type="text"
          value={value}
          autoComplete="off"
          spellCheck={false}
          maxLength={80}
          aria-invalid={error ? "true" : undefined}
          aria-describedby={error ? "order-id-error" : undefined}
          onChange={(e) => {
            setValue(e.target.value);
            setError(null);
          }}
        />
        <button type="submit" className="btn">
          Open order
        </button>
      </div>
      {error && (
        <p id="order-id-error" className="field-error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
