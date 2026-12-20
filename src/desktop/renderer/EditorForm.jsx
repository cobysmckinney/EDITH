import React, { useLayoutEffect, useRef, useState } from 'react';
import { Button, FormError } from './ui.jsx';

// Each draft owns a dialog. A late native close event from the previous
// editor must never discard a draft that just opened.
export function EditorDialog({ label, className, onCancel, children }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} aria-label={label} className={className} onCancel={event => {
    event.preventDefault();
    event.stopPropagation();
    if (!ref.current.querySelector('form[aria-busy=true]')) onCancel();
  }}>{children}</dialog>;
}

// Text inputs, selects and textareas all read and update the same field.
// Checkboxes and other non-string inputs use change directly.
export function inputsFor(values, change) {
  return key => ({ value: values[key], onChange: event => change(key, event.target.value) });
}

export function useFields(initial) {
  const [values, setValues] = useState(initial);
  const change = (key, value) => setValues(previous => ({ ...previous, [key]: value }));
  return { values, setValues, change, input: inputsFor(values, change) };
}

// Two submit events can arrive before React disables the form. Take only
// one, and leave all of the user's entries in place for a retry.
export function useSubmission(save, onError) {
  const pending = useRef(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const run = async (...args) => {
    if (pending.current) return;
    pending.current = true;
    setError('');
    setSaving(true);
    try { await save(...args); }
    catch (problem) {
      setError(problem?.message || String(problem));
      onError?.(problem);
    }
    finally { pending.current = false; setSaving(false); }
  };
  const submit = event => { event.preventDefault(); return run(); };
  return { submit, run, saving, error, setError };
}

export function EditorForm({ children, className, onSubmit, onCancel, submitLabel, submitDisabled = false, submitVariant = 'primary', savingLabel, actions, ...props }) {
  const { submit, saving, error } = useSubmission(onSubmit);
  return <form className={className ? `editor ${className}` : 'editor'} onSubmit={submit} aria-busy={saving} {...props}>
    <fieldset disabled={saving}>
      {children}
      <FormError>{error}</FormError>
      <div className="editor-actions">
        {actions}
        {onCancel && <Button variant="text" onClick={onCancel}>Cancel</Button>}
        <Button type="submit" variant={submitVariant} disabled={saving || submitDisabled}>{saving && savingLabel ? savingLabel : submitLabel}</Button>
      </div>
    </fieldset>
  </form>;
}
