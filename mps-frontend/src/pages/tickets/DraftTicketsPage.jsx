import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, Eye, X } from 'lucide-react'
import PageHeader from '../../components/PageHeader'
import Modal from '../../components/Modal'
import ConfirmDialog from '../../components/ConfirmDialog'
import ErrorAlert from '../../components/ErrorAlert'
import EmptyState from '../../components/EmptyState'
import FormField, { inputCls } from '../../components/FormField'
import { useToast } from '../../components/Toast'
import { useDocTitle } from '../../hooks/useDocTitle'
import { fmtDateTime } from '../../utils/format'
import { COLOR_CONSUMABLES } from '../../utils/consumables'
import {
  useAdminDrafts,
  usePassDraft,
  useRefuseDraft,
  fetchTicketDraft,
} from '../../api/hooks/useTickets'

const errMsg = (err) => err?.response?.data?.error || err?.message || ''

// refused → sent back, waiting → stock for the location isn't in yet, ready → can be passed now
function draftState(d) {
  if (d.refusedAt) return 'refused'
  const stockIn = d.stockCovered || (!d.stockUnavailable && d.hasStockFields)
  return stockIn ? 'ready' : 'waiting'
}

const BADGE = {
  ready:   'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400',
  waiting: 'bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-300',
  refused: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400',
}

const COUNTERS = [
  { key: 'a4Bw', label: 'A4 B&W' },
  { key: 'a3Bw', label: 'A3 B&W' },
  { key: 'a4Color', label: 'A4 Colour' },
  { key: 'a3Color', label: 'A3 Colour' },
]

const STOCK_KEYS = [
  ['cQty', 'C'], ['mQty', 'M'], ['yQty', 'Y'], ['kQty', 'K'],
  ['r1Qty', 'R1'], ['r2Qty', 'R2'], ['r3Qty', 'R3'], ['r4Qty', 'R4'], ['wasteTonQty', 'W'],
]

// ── Detail: everything the engineer saved, including photos ──────────────────

function DraftDetailModal({ draft, onClose }) {
  const { t } = useTranslation()
  const [payload, setPayload] = useState(null)
  const [error, setError] = useState('')
  const [zoom, setZoom] = useState(null)

  useEffect(() => {
    let cancelled = false
    fetchTicketDraft(draft.billingCycleId, draft.printerId)
      .then(res => { if (!cancelled) setPayload(res.payload ?? {}) })
      .catch(err => { if (!cancelled) setError(errMsg(err)) })
    return () => { cancelled = true }
  }, [draft.billingCycleId, draft.printerId])

  const form = payload?.form ?? {}
  const photos = payload?.photos ?? []
  const consumables = payload?.consumables ?? {}
  const stockFields = payload?.stock?.fields ?? {}

  return (
    <Modal open onClose={onClose} title={`${draft.serialNumber} — ${draft.model}`}>
      <p className="text-xs text-gray-500 dark:text-gray-400">
        {draft.customerName} · {draft.cycleName}{draft.location ? ` · ${draft.location}` : ''}
      </p>
      <ErrorAlert message={error} />
      {!payload && !error && <p className="text-sm text-gray-400">{t('common.loading')}</p>}
      {payload && (
        <>
          <div className="grid grid-cols-2 gap-2 text-sm">
            {COUNTERS.map(c => (
              <div key={c.key} className="rounded-lg bg-gray-50 px-3 py-2 dark:bg-gray-800">
                <p className="text-xs text-gray-500 dark:text-gray-400">{c.label}</p>
                <p className="font-medium text-gray-900 dark:text-gray-100">
                  {form[c.key] === '' || form[c.key] == null ? <span className="text-red-500">{t('tickets.review.missing')}</span> : Number(form[c.key]).toLocaleString()}
                </p>
              </div>
            ))}
          </div>

          <div>
            <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-500">{t('tickets.review.consumables')}</p>
            <p className="text-sm text-gray-800 dark:text-gray-200">
              {COLOR_CONSUMABLES.map(c => {
                const v = consumables[c]
                return `${c}: ${v === '' || v == null ? '—' : `${v}%`}`
              }).join('  ·  ')}
            </p>
          </div>

          <div>
            <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-500">{t('tickets.review.stock')}</p>
            {draft.stockCovered && <p className="text-sm text-green-700 dark:text-green-400">{t('tickets.review.stockCovered')}</p>}
            {payload.stock?.unavailable && (
              <p className="text-sm text-purple-700 dark:text-purple-300">⏸ {t('tickets.waitingForStock')}: {payload.stock.reason}</p>
            )}
            {!draft.stockCovered && !payload.stock?.unavailable && Object.keys(stockFields).length === 0 && (
              <p className="text-sm text-gray-400">{t('tickets.review.noStock')}</p>
            )}
            {!draft.stockCovered && !payload.stock?.unavailable && Object.entries(stockFields).map(([model, f]) => (
              <p key={model} className="text-sm text-gray-800 dark:text-gray-200">
                <span className="font-medium">{model}</span>: {STOCK_KEYS.map(([k, s]) => `${s} ${f?.[k] ?? 0}`).join(' · ')}
              </p>
            ))}
          </div>

          <div>
            <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-500">{t('tickets.review.location')}</p>
            <p className="text-sm text-gray-800 dark:text-gray-200">
              {payload.coords
                ? `${Number(payload.coords.latitude).toFixed(5)}, ${Number(payload.coords.longitude).toFixed(5)}`
                : t('tickets.review.noCoords')}
            </p>
          </div>

          <div>
            <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-500">
              {t('tickets.review.photos')} ({photos.length})
            </p>
            {photos.length === 0 ? (
              <p className="text-sm text-red-500">{t('tickets.review.noPhotos')}</p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {photos.map((p, i) => (
                  <button key={i} type="button" onClick={() => setZoom(p)} className="overflow-hidden rounded-lg border border-gray-200 dark:border-gray-700">
                    <img src={`data:${p.mimeType};base64,${p.data}`} alt="" className="h-20 w-20 object-cover" />
                  </button>
                ))}
              </div>
            )}
            {zoom && (
              <div className="mt-3">
                <img src={`data:${zoom.mimeType};base64,${zoom.data}`} alt="" className="max-h-[50vh] w-full rounded-lg object-contain" />
                <button type="button" onClick={() => setZoom(null)} className="mt-1 text-xs text-gray-500 underline">{t('tickets.review.closePhoto')}</button>
              </div>
            )}
          </div>
        </>
      )}
    </Modal>
  )
}

// ── Refuse (reason required) ─────────────────────────────────────────────────

function RefuseModal({ draft, onClose }) {
  const { t } = useTranslation()
  const { showToast } = useToast()
  const refuse = useRefuseDraft()
  const [reason, setReason] = useState('')
  const [error, setError] = useState('')

  async function submit() {
    if (reason.trim().length < 3) { setError(t('tickets.review.reasonRequired')); return }
    try {
      await refuse.mutateAsync({ cycleId: draft.billingCycleId, printerId: draft.printerId, reason: reason.trim() })
      showToast({ title: t('tickets.review.refused'), variant: 'success' })
      onClose()
    } catch (err) {
      setError(errMsg(err))
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={t('tickets.review.refuseTitle')}
      footer={
        <>
          <button onClick={onClose} disabled={refuse.isPending} className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800 disabled:opacity-50">
            {t('common.cancel')}
          </button>
          <button onClick={submit} disabled={refuse.isPending} className="rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50">
            {refuse.isPending ? t('common.loading') : t('tickets.review.refuse')}
          </button>
        </>
      }
    >
      <p className="text-sm text-gray-700 dark:text-gray-300">
        {draft.serialNumber} — {draft.customerName} · {draft.cycleName}
      </p>
      <p className="text-xs text-gray-500 dark:text-gray-400">{t('tickets.review.refuseNote', { name: draft.savedByName })}</p>
      <FormField label={t('tickets.storageUnavailableReason')} required>
        <textarea rows={3} className={inputCls} value={reason} onChange={e => setReason(e.target.value)} />
      </FormField>
      <ErrorAlert message={error} />
    </Modal>
  )
}

// ── Page ─────────────────────────────────────────────────────────────────────

export default function DraftTicketsPage() {
  const { t } = useTranslation()
  const { showToast } = useToast()
  useDocTitle(t('tickets.review.title'))

  const { data: drafts = [], isLoading, error } = useAdminDrafts()
  const passMutation = usePassDraft()

  const [filter, setFilter] = useState('all')
  const [search, setSearch] = useState('')
  const [viewing, setViewing] = useState(null)
  const [refusing, setRefusing] = useState(null)
  const [passing, setPassing] = useState(null)
  const [passError, setPassError] = useState('')
  // Set when the normal pass was rejected only because a counter is lower than the previous reading
  const [canOverride, setCanOverride] = useState(false)

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase()
    return drafts
      .map(d => ({ ...d, state: draftState(d) }))
      .filter(d => filter === 'all' || d.state === filter)
      .filter(d => !q || [d.customerName, d.contractNumber, d.serialNumber, d.savedByName, d.location, d.city]
        .some(v => (v ?? '').toLowerCase().includes(q)))
  }, [drafts, filter, search])

  const counts = useMemo(() => {
    const c = { all: drafts.length, ready: 0, waiting: 0, refused: 0 }
    for (const d of drafts) c[draftState(d)]++
    return c
  }, [drafts])

  async function confirmPass() {
    setPassError('')
    try {
      await passMutation.mutateAsync({
        cycleId: passing.billingCycleId,
        printerId: passing.printerId,
        overrideCounters: canOverride,
      })
      showToast({ title: t('tickets.review.passed', { serial: passing.serialNumber }), variant: 'success' })
      setPassing(null)
      setCanOverride(false)
    } catch (err) {
      setPassError(errMsg(err))
      setCanOverride(err?.response?.data?.code === 'COUNTER_LOWER')
    }
  }

  return (
    <div>
      <PageHeader title={t('tickets.review.title')} subtitle={t('tickets.review.subtitle')} />

      <div className="mb-4 flex flex-wrap items-center gap-2">
        {['all', 'ready', 'waiting', 'refused'].map(f => (
          <button
            key={f}
            onClick={() => setFilter(f)}
            className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${
              filter === f
                ? 'bg-brand-500 text-white'
                : 'bg-gray-100 text-gray-600 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700'
            }`}
          >
            {t(`tickets.review.filter_${f}`)} ({counts[f]})
          </button>
        ))}
        <input
          className={`${inputCls} ms-auto max-w-xs`}
          placeholder={t('tickets.review.search')}
          value={search}
          onChange={e => setSearch(e.target.value)}
        />
      </div>

      <ErrorAlert message={error ? errMsg(error) : ''} />

      <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white shadow-sm dark:border-gray-700 dark:bg-gray-900">
        <table className="min-w-full divide-y divide-gray-100 dark:divide-gray-800">
          <thead className="bg-gray-50 dark:bg-gray-800">
            <tr>
              {['customer', 'printer', 'cycle', 'engineer', 'saved', 'status', 'actions'].map(k => (
                <th key={k} className="px-4 py-3 text-start text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                  {t(`tickets.review.col_${k}`)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
            {isLoading ? (
              <tr><td colSpan={7} className="px-4 py-6 text-sm text-gray-400">{t('common.loading')}</td></tr>
            ) : rows.length === 0 ? (
              <tr><td colSpan={7}><EmptyState title={t('tickets.review.empty')} /></td></tr>
            ) : rows.map(d => (
              <tr key={d.id} className="align-top">
                <td className="px-4 py-3 text-sm">
                  <p className="font-medium text-gray-900 dark:text-gray-100">{d.customerName}</p>
                  <p className="text-xs text-gray-500 dark:text-gray-400">{d.contractNumber}</p>
                </td>
                <td className="px-4 py-3 text-sm">
                  <p className="font-mono text-gray-900 dark:text-gray-100">{d.serialNumber}</p>
                  <p className="text-xs text-gray-500 dark:text-gray-400">{d.model}{d.location ? ` · ${d.location}` : ''}</p>
                </td>
                <td className="px-4 py-3 text-sm text-gray-700 dark:text-gray-300">{d.cycleName}</td>
                <td className="px-4 py-3 text-sm text-gray-700 dark:text-gray-300">{d.savedByName}</td>
                <td className="px-4 py-3 text-sm text-gray-500 dark:text-gray-400">
                  {fmtDateTime(d.updatedAt)}
                  <p className="text-xs">{t('tickets.review.photoCount', { n: d.photoCount })}</p>
                </td>
                <td className="px-4 py-3 text-sm">
                  <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${BADGE[d.state]}`}>
                    {t(`tickets.review.state_${d.state}`)}
                  </span>
                  {d.state === 'waiting' && d.stockReason && (
                    <p className="mt-1 text-xs text-purple-700 dark:text-purple-300">{d.stockReason}</p>
                  )}
                  {d.state === 'refused' && (
                    <p className="mt-1 text-xs text-red-600 dark:text-red-400">
                      {d.refusedReason} — {d.refusedByName}
                    </p>
                  )}
                </td>
                <td className="px-4 py-3">
                  <div className="flex items-center gap-1.5">
                    <button onClick={() => setViewing(d)} title={t('tickets.review.view')} className="rounded-lg border border-gray-200 p-1.5 text-gray-600 hover:bg-gray-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800">
                      <Eye className="h-4 w-4" />
                    </button>
                    <button
                      onClick={() => { setPassError(''); setCanOverride(false); setPassing(d) }}
                      disabled={d.state !== 'ready'}
                      title={d.state === 'ready' ? t('tickets.review.pass') : d.state === 'refused' ? t('tickets.review.passBlockedRefused') : t('tickets.review.passBlockedStock')}
                      className="rounded-lg border border-green-200 p-1.5 text-green-700 hover:bg-green-50 disabled:cursor-not-allowed disabled:opacity-40 dark:border-green-800 dark:text-green-400 dark:hover:bg-green-900/20"
                    >
                      <Check className="h-4 w-4" />
                    </button>
                    <button onClick={() => setRefusing(d)} title={t('tickets.review.refuse')} className="rounded-lg border border-red-200 p-1.5 text-red-600 hover:bg-red-50 dark:border-red-800 dark:text-red-400 dark:hover:bg-red-900/20">
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {viewing && <DraftDetailModal draft={viewing} onClose={() => setViewing(null)} />}
      {refusing && <RefuseModal draft={refusing} onClose={() => setRefusing(null)} />}
      {passing && (
        <ConfirmDialog
          open
          onClose={() => { setPassing(null); setCanOverride(false) }}
          onConfirm={confirmPass}
          loading={passMutation.isPending}
          title={t('tickets.review.passTitle')}
          description={`${t('tickets.review.passNote', { serial: passing.serialNumber, name: passing.savedByName, cycle: passing.cycleName })}${passError ? `\n\n⚠ ${passError}` : ''}${canOverride ? `\n\n${t('tickets.review.passAnywayNote')}` : ''}`}
          confirmLabel={canOverride ? t('tickets.review.passAnyway') : t('tickets.review.pass')}
          confirmClassName={canOverride
            ? 'rounded-lg bg-amber-600 px-4 py-2 text-sm font-medium text-white hover:bg-amber-700 disabled:opacity-50'
            : 'rounded-lg bg-green-600 px-4 py-2 text-sm font-medium text-white hover:bg-green-700 disabled:opacity-50'}
        />
      )}
    </div>
  )
}
