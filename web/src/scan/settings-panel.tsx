import { useState, type FormEvent } from 'react';
import { when, type Strategy, type ScanState } from './shared';

/** The daily scan's settings panel: the on/off switch, scan time and strategies, saved as one draft. */

type SettingsDraft = { enabled: boolean; timeIst: string; strategies: Strategy[] };

const draftOf = (settings: ScanState['settings']): SettingsDraft => ({
  enabled: settings.enabled,
  timeIst: settings.timeIst,
  strategies: (['mobile', 'desktop'] as const).filter((strategy) => settings.strategies.includes(strategy)),
});

/**
 * The scan's settings, edited as a draft: every control changes at once on screen, and
 * nothing reaches the server until Save. Save sends only the fields that changed.
 */
export function Settings({
  data,
  activePages,
  onSave,
  onTagReports,
}: {
  data: ScanState;
  activePages: number | undefined;
  onSave: (body: Partial<SettingsDraft>) => Promise<boolean>;
  /** Tags the scan reports saved before tagging existed (item 5). */
  onTagReports: () => Promise<{ found: number; tagged: number }>;
}) {
  const { settings } = data;
  const saved = draftOf(settings);
  const savedKey = JSON.stringify(saved);
  const [draft, setDraft] = useState<SettingsDraft>(saved);
  const [saving, setSaving] = useState(false);
  const [justSaved, setJustSaved] = useState(false);

  // A newer saved version (this save, or someone else's) replaces the draft, unless it has unsaved edits.
  const [base, setBase] = useState(savedKey);
  if (base !== savedKey) {
    setBase(savedKey);
    if (JSON.stringify(draft) === base) setDraft(saved);
  }

  const changes: Partial<SettingsDraft> = {};
  if (draft.enabled !== saved.enabled) changes.enabled = draft.enabled;
  if (draft.timeIst !== saved.timeIst) changes.timeIst = draft.timeIst;
  if (draft.strategies.join() !== saved.strategies.join()) changes.strategies = draft.strategies;
  const dirty = Object.keys(changes).length > 0;
  const validTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(draft.timeIst);

  const toggleStrategy = (strategy: Strategy) => {
    setJustSaved(false);
    setDraft((current) => {
      const has = current.strategies.includes(strategy);
      // At least one strategy is scanned: to stop scanning, turn the scan off.
      if (has && current.strategies.length === 1) return current;
      const next = has ? current.strategies.filter((entry) => entry !== strategy) : [...current.strategies, strategy];
      return { ...current, strategies: (['mobile', 'desktop'] as const).filter((entry) => next.includes(entry)) };
    });
  };

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!dirty || !validTime || saving) return;
    setSaving(true);
    const ok = await onSave(changes);
    setSaving(false);
    setJustSaved(ok);
  }

  const items = activePages === undefined ? null : activePages * draft.strategies.length;

  // The head's status: what Save would do, or when the settings last changed. The full time is on hover.
  const changed = settings.updatedBy ? `Changed ${shortWhen(settings.updatedAt)} by ${settings.updatedBy}` : 'Defaults, never changed';
  const status = saving ? '' : dirty ? 'Unsaved changes' : justSaved ? 'Saved' : changed;
  const statusTitle = settings.updatedBy ? `Changed by ${settings.updatedBy}, ${when(settings.updatedAt)}` : undefined;

  return (
    <form className="panel scan-settings" onSubmit={(event) => void save(event)}>
      <div className="scan-settings-head">
        <h2 className="panel-title">Settings</h2>
        <span className={`scan-settings-status${dirty && !saving ? ' is-dirty' : ''}`} role="status" title={statusTitle}>
          {status}
        </span>
        {dirty && !saving && (
          <button
            className="button button-quiet button-compact"
            type="button"
            onClick={() => {
              setDraft(saved);
              setJustSaved(false);
            }}
          >
            Discard
          </button>
        )}
        <button className="button button-primary button-compact" type="submit" disabled={!dirty || !validTime || saving} aria-busy={saving}>
          {saving && <span className="spinner spinner-small" aria-hidden="true" />}
          {saving ? 'Saving' : 'Save'}
        </button>
      </div>

      <div className="scan-setting">
        <span className="scan-setting-name" id="scan-enabled-label">
          Daily scan
        </span>
        <div className="scan-setting-controls">
          <label className="switch" title={draft.enabled ? 'Starts by itself every day at this time.' : 'Off: only Run now starts a scan.'}>
            <input
              type="checkbox"
              role="switch"
              aria-labelledby="scan-enabled-label"
              checked={draft.enabled}
              onChange={(event) => {
                setJustSaved(false);
                setDraft((current) => ({ ...current, enabled: event.target.checked }));
              }}
            />
            <span className="switch-track" aria-hidden="true" />
            <span className="switch-label">{draft.enabled ? 'On' : 'Off'}</span>
          </label>
          <label className="scan-setting-inline" htmlFor="scan-time">
            at
          </label>
          <input
            id="scan-time"
            className="input scan-time-input"
            type="time"
            title="Start time, India time: the scan starts at the first minute after it."
            aria-label="Start time (IST)"
            value={draft.timeIst}
            aria-invalid={validTime ? undefined : true}
            onChange={(event) => {
              setJustSaved(false);
              setDraft((current) => ({ ...current, timeIst: event.target.value }));
            }}
            required
          />
          <span className="scan-setting-inline">IST</span>
        </div>
      </div>

      <div className="scan-setting">
        <span className="scan-setting-name" id="scan-strategies-label">
          Strategies
        </span>
        <div className="scan-setting-controls">
          <div className="segmented" role="group" aria-labelledby="scan-strategies-label">
            {(['mobile', 'desktop'] as const).map((strategy) => {
              const on = draft.strategies.includes(strategy);
              const last = on && draft.strategies.length === 1;
              return (
                <label key={strategy} className={`segment${on ? ' is-on' : ''}`} title={last ? 'At least one strategy is scanned. To stop scanning, turn the scan off.' : undefined}>
                  <input type="checkbox" checked={on} disabled={last} onChange={() => toggleStrategy(strategy)} />
                  {strategy === 'mobile' ? 'Mobile' : 'Desktop'}
                </label>
              );
            })}
          </div>
          {items !== null && (
            <span className="scan-setting-inline" title="Mobile items run first. Each item is 10 PSI runs.">
              {items} item{items === 1 ? '' : 's'}, {items * settings.runs} PSI calls a day
            </span>
          )}
        </div>
      </div>

      <div className="scan-setting">
        <span className="scan-setting-name">Issues</span>
        <div className="scan-setting-controls">
          {data.issues.on ? (
            <>
              <span className="badge badge-good">On</span>
              <a
                className="scan-setting-inline"
                href={`https://github.com/${data.issues.repo}/issues`}
                target="_blank"
                rel="noreferrer"
                title="A confirmed drop opens an issue here, and it closes by itself after 2 good days."
              >
                {data.issues.repo}
              </a>
            </>
          ) : (
            <span className="text-warn scan-setting-inline">Off: {data.issues.offReason ?? 'GITHUB_ISSUES_TOKEN is not set'}</span>
          )}
        </div>
      </div>

      <TagOldReports onTag={onTagReports} />
    </form>
  );
}

/** "11 Dec, 09:41": short enough for the panel's head; the full time is in its title. */
function shortWhen(iso: string | null | undefined): string {
  if (!iso) return '';
  return new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

/**
 * Scan reports are kept out of the report list from the day they are saved. Reports the scan saved
 * before that are tagged here, once: it only marks them (nothing is deleted) and is safe to run again.
 * A settings row like the others; the full result is on hover, a short one shown.
 */
function TagOldReports({ onTag }: { onTag: () => Promise<{ found: number; tagged: number }> }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ short: string; full: string } | null>(null);
  async function tag() {
    setBusy(true);
    setResult(null);
    try {
      const { found, tagged } = await onTag();
      setResult(
        tagged === 0
          ? // Not a count of reports: `found` counts the ids scan items name, some never saved (code review #2).
            { short: 'Nothing to tag', full: found === 0 ? 'No scan reports yet.' : 'Nothing left to tag: no scan report is in the report list.' }
          : { short: `Tagged ${tagged}`, full: `Took ${tagged} old scan report${tagged === 1 ? '' : 's'} out of the report list.` },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setResult({ short: 'Could not tag', full: message });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="scan-setting">
      <span className="scan-setting-name">Scan reports</span>
      <div className="scan-setting-controls">
        <span className="scan-setting-inline" title="Kept out of the report list from the day they are saved. Show scan reports in the sidebar brings them back.">
          Hidden from the report list
        </span>
        <button
          className="button button-quiet button-compact"
          type="button"
          onClick={tag}
          disabled={busy}
          aria-busy={busy}
          title="Also hide the scan reports saved before this. It only tags them, deletes nothing, and is safe to run again."
        >
          {busy && <span className="spinner spinner-small" aria-hidden="true" />}
          Tag old ones
        </button>
        <span className="scan-setting-inline" role="status" title={result?.full}>
          {result?.short}
        </span>
      </div>
    </div>
  );
}
