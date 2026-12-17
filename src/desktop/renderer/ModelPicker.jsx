import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from './Icons.jsx';
import { MODE_LABEL, providerOff, offUntilLabel, useDismiss, SearchField, savedWindow } from './ui.jsx';

const api = window.wingman;

// Models to offer for one provider: recent ones first, then any loaded list,
// narrowed by the search text.
function modelsFor(provider, loaded, query) {
  const all = [...new Set([...provider.models, ...(Array.isArray(loaded) ? loaded : [])])];
  const needle = query.trim().toLowerCase();
  return needle ? all.filter(model => model.toLowerCase().includes(needle)) : all;
}

function ProviderModels({ provider, current, loaded, query, onChoose, onLoad }) {
  const models = modelsFor(provider, loaded, query);
  const typed = query.trim();
  const offerTyped = provider.dialect !== 'envision' && typed && !/\s/.test(typed) && !models.includes(typed);
  return <section className="model-group" aria-label={provider.name}>
    <header><strong>{provider.name}</strong><span className="tag">{MODE_LABEL[provider.toolMode]}</span>
      {providerOff(provider) && <span className="tag tag-rose" title="It reported a usage limit; Wingman uses other providers for its models until then.">Off {offUntilLabel(provider)}</span>}</header>
    {provider.dialect === 'envision' && <p className="model-group-note">Text only · up to 256 KiB per request · {provider.timeoutSeconds}s timeout. Add models in Manage providers.</p>}
    <div role="listbox" aria-label={`${provider.name} models`}>
      {models.map(model => {
        const selected = current.provider === provider.id && current.model === model;
        return <button key={model} type="button" role="option" aria-selected={selected} className="model-option" onClick={() => onChoose(provider.id, model)}>
          <span>{model}</span>{selected && <span className="model-check" aria-hidden="true">✓</span>}
        </button>;
      })}
      {offerTyped && <button type="button" className="model-option model-typed" onClick={() => onChoose(provider.id, typed)}>
        <span>Use {typed}</span>
      </button>}
      {!models.length && !offerTyped && <p className="model-empty">{query ? 'No model matches.' : 'No models used yet.'}</p>}
    </div>
    {loaded === 'loading' ? <p className="model-empty"><span className="spinner" /> Loading models…</p>
      : provider.dialect !== 'envision' && !Array.isArray(loaded) && <button type="button" className="text-button small-button" onClick={() => onLoad(provider.id)}>Show all models</button>}
  </section>;
}

// Chooses this chat's provider and model. selection: the chat's own choice
// ({ providerId, model }); routing: the providers its requests use.
// unknownWindow: the chat's model does not report its context window
// (#742), marked here with "Set context window" (onSetWindow) instead of a
// message in the chat.
export function ModelPicker({ view, selection, routing, busy, unknownWindow = null, onUse, onManage, onSetWindow, onError }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [loaded, setLoaded] = useState({});
  const root = useRef(null);
  const search = useRef(null);
  const trigger = useRef(null);
  const current = useMemo(() => (selection ? { provider: selection.providerId, model: selection.model } : { provider: view?.active, model: view?.model }),
    [view, selection]);
  const active = view?.providers.find(provider => provider.id === current.provider);
  const balanced = routing?.providers ?? view?.balance?.providers ?? [];
  const activeDisabled = routing ? routing.activeDisabled : view?.activeDisabled;
  const windowNote = unknownWindow && unknownWindow.providerId === current.provider && unknownWindow.model === current.model && !savedWindow(view, unknownWindow)
    ? `${unknownWindow.model} does not report its context window, so Wingman assumes ${(unknownWindow.assumedTokens ?? 32_000).toLocaleString('en-US')} tokens and shortens long conversations sooner.`
    : '';

  useEffect(() => {
    if (!open) return undefined;
    search.current?.focus();
    return undefined;
  }, [open]);
  useDismiss(open, root, () => setOpen(false), { escape: true, returnTo: trigger });

  const load = id => {
    setLoaded(previous => ({ ...previous, [id]: 'loading' }));
    api.providerModels(id).then(models => setLoaded(previous => ({ ...previous, [id]: models })), error => {
      setLoaded(previous => ({ ...previous, [id]: undefined }));
      onError(error);
    });
  };
  const choose = (providerId, model) => {
    setOpen(false); setQuery('');
    if (providerId === current.provider && model === current.model) return;
    onUse(providerId, model);
  };

  if (!view?.providers.length) {
    return <button type="button" className="model-trigger" onClick={onManage}><Icon name="plus" size={14} /> Add a model provider</button>;
  }
  return <div className="model-picker" ref={root}>
    <button ref={trigger} type="button" className="model-trigger" aria-haspopup="dialog" aria-expanded={open} disabled={busy}
      title={busy ? 'Finish or stop this chat’s task to switch its model' : 'Choose the model for this chat'} onClick={() => setOpen(value => !value)}>
      <span className="model-name">{current.model || 'Choose a model'}</span>
      {windowNote && <span className="model-window-mark" role="img" aria-label="Context window not known" title={windowNote}>?</span>}
      {activeDisabled
        ? <span className="model-limited" title={`${active?.name ?? 'This provider'} hit its usage limit${balanced.length ? `; using ${balanced.map(entry => entry.name).join(', ')}` : ''}`}>
          {balanced.length ? `via ${balanced[0].name}${balanced.length > 1 ? ` +${balanced.length - 1}` : ''}` : 'usage limit'}</span>
        : balanced.length > 1
          ? <span className="model-balanced" title={`Balanced across ${balanced.map(entry => entry.name).join(', ')}`}>{balanced.length} providers</span>
          : active && view.providers.length > 1 && <span className="model-provider">{active.name}</span>}
      <Icon name="chevron" size={14} />
    </button>
    {open && <div className="model-menu" role="dialog" aria-label="Choose a model">
      <SearchField inputRef={search} value={query} onChange={setQuery} placeholder="Find a model, or type its ID" label="Find a model" />
      {windowNote && <div className="model-window-note">
        <p>{windowNote}</p>
        <button type="button" className="outline-button small-button" onClick={() => { setOpen(false); (onSetWindow ?? onManage)(); }}>Set context window</button>
      </div>}
      <p className="model-balance-note">For this chat only; other chats keep theirs. New chats start with your latest choice.
        {view.balance?.enabled ? ' Load balancing is on: the model is shared across compatible providers that list it.' : ''}</p>
      <div className="model-groups">
        {view.providers.map(provider => <ProviderModels key={provider.id} provider={provider} current={current} loaded={loaded[provider.id]}
          query={query} onChoose={choose} onLoad={load} />)}
      </div>
      <button type="button" className="text-button model-manage" onClick={() => { setOpen(false); onManage(); }}>
        <Icon name="settings" size={14} /> Manage providers
      </button>
    </div>}
  </div>;
}
