import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle } from 'lucide-react'
import FormField, { inputCls } from '../../components/FormField'
import ConfirmDialog from '../../components/ConfirmDialog'
import { useToast } from '../../components/Toast'
import { fmtDateTime } from '../../utils/format'
import { useSaveMailSettings, useResetMailSettings } from '../../api/hooks/useNotifications'

const errMsg = (err) => err?.response?.data?.error || err?.message || ''
const DEFAULT_PORT = { starttls: 587, ssl: 465, none: 25 }

// Rendered with a `key` that changes after every save, so the form restarts from the saved values
export default function MailServerCard({ settings }) {
  const { t } = useTranslation()
  const { showToast } = useToast()
  const save = useSaveMailSettings()
  const reset = useResetMailSettings()

  const [form, setForm] = useState({
    host: settings.host || '',
    port: String(settings.port || 587),
    security: settings.security || 'starttls',
    username: settings.username || '',
    password: '',
    from: settings.from || '',
    appUrl: settings.appUrl || '',
  })
  const [clearPassword, setClearPassword] = useState(false)
  const [error, setError] = useState('')
  const [resetOpen, setResetOpen] = useState(false)

  const set = (k) => (e) => { setForm(f => ({ ...f, [k]: e.target.value })); setError('') }

  function changeSecurity(e) {
    const security = e.target.value
    setForm(f => {
      // Move the port along only while it still holds the previous type's default
      const wasDefault = Number(f.port) === DEFAULT_PORT[f.security]
      return { ...f, security, port: wasDefault ? String(DEFAULT_PORT[security]) : f.port }
    })
  }

  function submit(e) {
    e.preventDefault()
    setError('')
    save.mutate(
      { ...form, port: Number(form.port), clearPassword },
      {
        onSuccess: () => showToast({ title: t('notifications.mail.saved'), variant: 'success' }),
        onError: (err) => setError(errMsg(err) || t('notifications.failed')),
      },
    )
  }

  function doReset() {
    reset.mutate(undefined, {
      onSuccess: () => { setResetOpen(false); showToast({ title: t('notifications.mail.resetDone'), variant: 'success' }) },
      onError: (err) => { setResetOpen(false); setError(errMsg(err) || t('notifications.failed')) },
    })
  }

  return (
    <div className="rounded-lg border border-gray-200 bg-white shadow-sm dark:border-gray-700 dark:bg-gray-900">
      <div className="border-b border-gray-100 px-5 py-3 dark:border-gray-800">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-gray-400 dark:text-gray-500">{t('notifications.mail.title')}</h2>
      </div>

      <form onSubmit={submit} className="space-y-4 px-5 py-4">
        <p className="text-sm text-gray-500 dark:text-gray-400">
          {settings.source === 'database' && t('notifications.mail.sourceDatabase', {
            who: settings.updatedByName || '—',
            when: settings.updatedAt ? fmtDateTime(settings.updatedAt) : '—',
          })}
          {settings.source === 'environment' && t('notifications.mail.sourceEnvironment')}
          {settings.source === 'none' && t('notifications.mail.sourceNone')}
        </p>

        {settings.passwordUnreadable && (
          <div className="flex items-start gap-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-900/20 dark:text-amber-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0" />
            <span>{t('notifications.mail.passwordUnreadable')}</span>
          </div>
        )}

        <div className="grid gap-4 sm:grid-cols-2">
          <FormField label={t('notifications.mail.host')} required>
            <input value={form.host} onChange={set('host')} placeholder="smtp.office365.com" className={inputCls} autoComplete="off" />
          </FormField>
          <div className="grid grid-cols-2 gap-4">
            <FormField label={t('notifications.mail.port')} required>
              <input type="number" min="1" max="65535" value={form.port} onChange={set('port')} className={inputCls} />
            </FormField>
            <FormField label={t('notifications.mail.security')} required>
              <select value={form.security} onChange={changeSecurity} className={inputCls}>
                <option value="starttls">{t('notifications.mail.securityStarttls')}</option>
                <option value="ssl">{t('notifications.mail.securitySsl')}</option>
                <option value="none">{t('notifications.mail.securityNone')}</option>
              </select>
            </FormField>
          </div>
          <FormField label={t('notifications.mail.username')}>
            <input value={form.username} onChange={set('username')} placeholder="billing@company.com" className={inputCls} autoComplete="off" />
          </FormField>
          <FormField label={t('notifications.mail.password')}>
            <input
              type="password"
              value={form.password}
              onChange={(e) => { set('password')(e); if (e.target.value) setClearPassword(false) }}
              placeholder={settings.hasPassword && !clearPassword ? t('notifications.mail.passwordKeep') : ''}
              disabled={clearPassword}
              className={inputCls}
              autoComplete="new-password"
            />
            {settings.hasPassword && settings.source === 'database' && (
              <label className="mt-1.5 flex items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
                <input type="checkbox" checked={clearPassword} onChange={(e) => { setClearPassword(e.target.checked); if (e.target.checked) setForm(f => ({ ...f, password: '' })) }} />
                {t('notifications.mail.removePassword')}
              </label>
            )}
          </FormField>
          <FormField label={t('notifications.mail.from')} required>
            <input value={form.from} onChange={set('from')} placeholder="MPS Billing <billing@company.com>" className={inputCls} autoComplete="off" />
          </FormField>
          <FormField label={t('notifications.mail.appUrl')}>
            <input value={form.appUrl} onChange={set('appUrl')} placeholder="https://mps.farage.com" className={inputCls} autoComplete="off" />
          </FormField>
        </div>

        <p className="text-xs text-gray-400 dark:text-gray-500">{t('notifications.mail.passwordNote')}</p>
        {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="submit"
            disabled={save.isPending || !form.host.trim() || !form.from.trim()}
            className="rounded-lg bg-brand-600 px-4 py-2 text-sm font-medium text-white hover:bg-brand-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {save.isPending ? t('common.loading') : t('notifications.mail.save')}
          </button>
          {settings.source === 'database' && (
            <button
              type="button"
              onClick={() => setResetOpen(true)}
              className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
            >
              {t('notifications.mail.reset')}
            </button>
          )}
          <span className="text-xs text-gray-400 dark:text-gray-500">{t('notifications.mail.testHint')}</span>
        </div>
      </form>

      <ConfirmDialog
        open={resetOpen}
        onClose={() => setResetOpen(false)}
        onConfirm={doReset}
        title={t('notifications.mail.resetTitle')}
        description={t('notifications.mail.resetDesc')}
        loading={reset.isPending}
      />
    </div>
  )
}
