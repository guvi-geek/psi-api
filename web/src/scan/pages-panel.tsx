import { useEffect, useState, type FormEvent } from 'react';
import { pageAddress, SITE } from '../scan-ui';
import { GROUP_INFO, when, pathOf, usePaged, Pager, type Page, type Group, type PageChange } from './shared';

/** The scan's page list: one tab per group, adding pages, and turning them on or off or moving them. */

/**
 * The scan's pages, one tab per group. Each tab says what its group is for, adds pages to that
 * group, and lists them. Turning a page on or off, or moving it to the other group, shows at once
 * and saves in the background; a refused change goes back.
 */
export function Pages({
  data,
  onAdd,
  onChange,
}: {
  data: { pages: Page[]; groupBChangedAt: string | null } | undefined;
  /** Resolves to the server's refusal, or null when the page was added. */
  onAdd: (url: string, group: Group) => Promise<string | null>;
  onChange: (id: string, change: PageChange) => Promise<boolean>;
}) {
  const [tab, setTab] = useState<Group>('A');
  // Changes shown before the server confirms them, by page id.
  const [pending, setPending] = useState<Record<string, PageChange>>({});

  const pages = (data?.pages ?? []).map((page) => ({ ...page, ...pending[page.id] }));
  // Once the list from the server shows a change, it no longer needs to be overlaid.
  useEffect(() => {
    if (!data) return;
    setPending((current) => {
      const left = Object.entries(current).filter(([id, change]) => {
        const page = data.pages.find((entry) => entry.id === id);
        return page && Object.entries(change).some(([key, value]) => page[key as keyof Page] !== value);
      });
      return left.length === Object.keys(current).length ? current : Object.fromEntries(left);
    });
  }, [data]);

  const change = (id: string, next: PageChange) => {
    setPending((current) => ({ ...current, [id]: { ...current[id], ...next } }));
    void onChange(id, next).then((ok) => {
      if (ok) return;
      setPending((current) => {
        const { [id]: _refused, ...rest } = current;
        return rest;
      });
    });
  };

  const counts = (group: Group) => {
    const inGroup = pages.filter((page) => page.group === group);
    return { total: inGroup.length, on: inGroup.filter((page) => page.active).length };
  };

  return (
    <div className="panel table-panel">
      <div className="scan-panel-head">
        <h2 className="panel-title">Pages</h2>
        {data && <span className="muted scan-panel-count">{pages.filter((page) => page.active).length} scanned</span>}
      </div>

      <div className="tabs scan-group-tabs" role="tablist" aria-label="Page groups">
        {(['A', 'B'] as const).map((group) => {
          const { total, on } = counts(group);
          return (
            <button
              key={group}
              type="button"
              role="tab"
              id={`scan-tab-${group}`}
              aria-selected={tab === group}
              aria-controls="scan-group-panel"
              className={`tab${tab === group ? ' is-on' : ''}`}
              onClick={() => setTab(group)}
            >
              Group {group} · {GROUP_INFO[group].name}
              {data && (
                <span className="scan-tab-count" title={`${on} of ${total} scanned`}>
                  {on}/{total}
                </span>
              )}
            </button>
          );
        })}
      </div>

      <div id="scan-group-panel" role="tabpanel" aria-labelledby={`scan-tab-${tab}`}>
        <p className="note scan-group-about">
          {GROUP_INFO[tab].about}
          {tab === 'B' && ` Last change: ${data?.groupBChangedAt ? when(data.groupBChangedAt) : '—'}.`}
        </p>
        {/* A key per group: each tab keeps its own add field and its own page number. */}
        <AddPage key={`add-${tab}`} group={tab} onAdd={onAdd} />
        {data && <GroupList key={`list-${tab}`} group={tab} pages={pages.filter((page) => page.group === tab)} onChange={change} />}
      </div>
    </div>
  );
}

function AddPage({ group, onAdd }: { group: Group; onAdd: (url: string, group: Group) => Promise<string | null> }) {
  const [url, setUrl] = useState('');
  const [adding, setAdding] = useState(false);
  const [message, setMessage] = useState<{ kind: 'error' | 'done'; text: string } | null>(null);
  const address = pageAddress(url);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!address) {
      setMessage({ kind: 'error', text: 'Enter a page address, like /mlp/new-campaign or https://www.guvi.in/mlp/new-campaign.' });
      return;
    }
    setAdding(true);
    const refused = await onAdd(address, group);
    setAdding(false);
    // A refusal (already listed, not measurable) keeps the address, so it can be fixed.
    if (refused) {
      setMessage({ kind: 'error', text: refused });
      return;
    }
    setMessage({ kind: 'done', text: `Added ${pathOf(address)}. The next scan measures it.` });
    setUrl('');
  }

  return (
    <form className="scan-add" onSubmit={(event) => void submit(event)} noValidate>
      <div className="scan-add-row">
        <input
          className="input scan-add-address"
          type="text"
          inputMode="url"
          spellCheck={false}
          placeholder={group === 'B' ? '/mlp/new-campaign' : '/zen-class/new-course'}
          aria-label={`Page to add to Group ${group}`}
          aria-describedby={`scan-add-help-${group}`}
          aria-invalid={message?.kind === 'error' ? true : undefined}
          value={url}
          onChange={(event) => {
            setUrl(event.target.value);
            setMessage(null);
          }}
        />
        <button className="button button-primary" type="submit" disabled={adding} aria-busy={adding}>
          {adding && <span className="spinner spinner-small" aria-hidden="true" />}
          {adding ? 'Adding' : `Add to Group ${group}`}
        </button>
      </div>
      {message ? (
        <p className={message.kind === 'error' ? 'form-error' : 'note text-good'} role={message.kind === 'error' ? 'alert' : 'status'}>
          {message.text}
        </p>
      ) : (
        <p className="note" id={`scan-add-help-${group}`}>
          {address && url.trim() !== address ? (
            <>
              Adds <span className="mono">{address}</span>
            </>
          ) : (
            <>A path is enough: pages are on {SITE}.</>
          )}
        </p>
      )}
    </form>
  );
}

function GroupList({ group, pages, onChange }: { group: Group; pages: Page[]; onChange: (id: string, change: PageChange) => void }) {
  const paged = usePaged(pages);
  const other: Group = group === 'A' ? 'B' : 'A';
  if (pages.length === 0) return <p className="empty">No pages in Group {group} yet. Add one above.</p>;
  return (
    <>
      <div className="table-scroll">
        <table className="table scan-pages-table">
          <thead>
            <tr>
              <th scope="col">Page</th>
              <th scope="col">Scanned</th>
              <th scope="col">Changed</th>
              <th scope="col">
                <span className="visually-hidden">Move</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {paged.rows.map((page) => (
              <tr key={page.id} className={page.active ? undefined : 'scan-page-off'}>
                <td className="mono" title={page.url}>
                  <span className="scan-path">{pathOf(page.url)}</span>
                </td>
                <td>
                  <button
                    type="button"
                    className={`scan-toggle ${page.active ? 'is-on' : 'is-off'}`}
                    aria-pressed={page.active}
                    aria-label={`${pathOf(page.url)}: ${page.active ? 'scanned. Turn off' : 'not scanned. Turn on'}`}
                    title={page.active ? 'Scanned. Click to turn off.' : 'Not scanned. Click to turn on.'}
                    onClick={() => onChange(page.id, { active: !page.active })}
                  >
                    {page.active ? 'On' : 'Off'}
                  </button>
                </td>
                <td className="muted">
                  {page.updatedBy}, {when(page.updatedAt)}
                </td>
                <td className="num">
                  <button type="button" className="button button-quiet scan-move" onClick={() => onChange(page.id, { group: other })}>
                    Move to {other}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pager label={`Group ${group} pages`} noun={['page', 'pages']} paged={paged} />
    </>
  );
}
