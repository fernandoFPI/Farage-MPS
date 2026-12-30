import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { Trash2, UserPlus, Send, AlertTriangle, ArrowLeft } from 'lucide-react'
import PageHeader from '../../components/PageHeader'
import MailServerCard from './MailServerCard'
import LoadingSpinner from '../../components/LoadingSpinner'
import ErrorAlert from '../../components/ErrorAlert'
import EmptyState from '../../components/EmptyState'
import ConfirmDialog from '../../components/ConfirmDialog'
import SearchableSelect from '../../components/SearchableSelect'
import { inputCls } from '../../components/FormField'
import { useToast } from '../../components/Toast'
import { useDocTitle } from '../../hooks/useDocTitle'
import { useAuth } from '../../context/AuthContext'
import { useUsers } from '../../api/hooks/useUsers'
import { useSettingsRaw, useUpdateSetting } from '../../api/hooks/useSettings'
import {
  useNotificationStatus,
  useNotificationRecipients,
  useAddRecipient,
  useUpdateRecipient,
  useRemoveRecipient,
  useSendTestEmail,
  useMailSettings,
} from '../../api/hooks/useNotifications'

const ENABLED_KEY = 'cycle_confirm_email_enabled'
const errMsg = (err) => err?.response?.data?.error || err?.message || ''
const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/

function Toggle({ enabled, onChange, disabled, label }) {
  return (
    <button
      role="switch"
      aria-checked={enabled}
      aria-label={label}
      onClick={onChange}
      disabled={disabled}
      className={`relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 disabled:opacity-50 disabled:cursor-not-allowed ${
        enabled ? 'bg-brand-600 dark:bg-brand-500' : 'bg-gray-200 dark:bg-gray-700'
      }`}
    >
      <span className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-white shadow transform transition-transform duration-200 ${enabled ? 'translate-x-5' : 'translate-x-0'}`} />
    </button>
  )
}

export default function NotificationsPage() {
  const { t } = useTranslation()
  useDocTitle(t('notifications.title'))
  const { showToast } = useToast()

  const { data: status, isLoading: statusLoading } = useNotificationStatus()
  const { data: recipients = [], isLoading, error } = useNotificationRecipients()
  const { data: users = [] } = useUsers()
  const { data: settings } = useSettingsRaw()
  const updateSetting = useUpdateSetting()
  const addRecipient = useAddRecipient()
  const updateRecipient = useUpdateRecipient()
  const removeRecipient = useRemoveRecipient()
  const sendTest = useSendTestEmail()
  const { data: mailSettings } = useMailSettings()

  const [userId, setUserId] = useState(null)
  const [email, setEmail] = useState('')
  const [name, setName] = useState('')
  const [emailError, setEmailError] = useState('')
  const [toRemove, setToRemove] = useState(null)
  const [testResult, setTestResult] = useState(null)
  const { user } = useAuth()
  const [testTo, setTestTo] = useState(user?.email ?? '')

  const enabledSetting = settings?.find(s => s.key === ENABLED_KEY)
  const enabled = enabledSetting ? enabledSetting.value !== 'false' : true

  // Active users who are not on the list yet and have an email
  const userOptions = useMemo(() => {
    const taken = new Set(recipients.filter(r => r.isUser).map(r => r.userId))
    return users
      .filter(u => u.isActive && u.email && !taken.has(u.id))
      .map(u => ({ value: u.id, label: `${u.fullName} — ${u.email}` }))
  }, [users, recipients])

  function onError(err) { showToast({ title: errMsg(err) || t('notifications.failed'), variant: 'error' }) }

  function toggleEnabled() {
    updateSetting.mutate(
      { key: ENABLED_KEY, value: enabled ? 'false' : 'true' },
      { onSuccess: () => showToast({ title: t('settings.settingUpdated'), variant: 'success' }), onError },
    )
  }

  function addUser() {
    if (!userId) return
    addRecipient.mutate({ userId }, { onSuccess: () => setUserId(null), onError })
  }

  function addExternal(e) {
    e.preventDefault()
    const clean = email.trim()
    if (!EMAIL_RE.test(clean)) return setEmailError(t('notifications.invalidEmail'))
    setEmailError('')
    addRecipient.mutate({ email: clean, name: name.trim() }, {
      onSuccess: () => { setEmail(''); setName('') },
      onError,
    })
  }

  function sendTestEmail() {
    setTestResult(null)
    sendTest.mutate(testTo.trim(), {
      onSuccess: (r) => {
        setTestResult(r)
        showToast({ title: t('notifications.testSent', { email: r.sentTo }), variant: 'success' })
      },
      onError,
    })
  }

  if (isLoading || statusLoading) return <LoadingSpinner />

  return (
    <div>
      <PageHeader title={t('notifications.title')} subtitle={t('notifications.subtitle')} />
      <Link to="/settings" className="mb-4 inline-flex items-center gap-1 text-sm text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200">
        <ArrowLeft className="h-4 w-4 rtl:rotate-180" />{t('notifications.backToSettings')}
      </Link>

      <div className="max-w-3xl space-y-6">
        {status && !status.configured && (
          <div className="flex items-start gap-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-900/20 dark:text-amber-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0" />
            <div>
              <p className="font-medium">{t('notifications.notConfiguredTitle')}</p>
              <p className="mt-0.5">{t('notifications.notConfiguredBody')}</p>
            </div>
          </div>
        )}

        <div className="rounded-lg border border-gray-200 bg-white shadow-sm dark:border-gray-700 dark:bg-gray-900">
          <div className="flex items-start justify-between gap-6 px-5 py-4">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-gray-800 dark:text-gray-200">{t('notifications.enableTitle')}</p>
              <p className="mt-0.5 text-sm text-gray-500 dark:text-gray-400">{t('notifications.enableDesc')}</p>
              {status?.configured && status.from && (
                <p className="mt-2 text-xs text-gray-400 dark:text-gray-500">{t('notifications.sentFrom', { from: status.from })}</p>
              )}
              {status?.configured && !status.linkConfigured && (
                <p className="mt-1 text-xs text-amber-600 dark:text-amber-400">{t('notifications.noLinkWarning')}</p>
              )}
            </div>
            <div className="flex flex-shrink-0 flex-col items-end gap-3 pt-0.5">
              <Toggle enabled={enabled} onChange={toggleEnabled} disabled={updateSetting.isPending} label={t('notifications.enableTitle')} />
              <input
                type="email"
                value={testTo}
                onChange={e => setTestTo(e.target.value)}
                placeholder={t('notifications.testToPlaceholder')}
                aria-label={t('notifications.testTo')}
                className={`${inputCls} w-60 !py-1.5 text-xs`}
              />
              <button
                onClick={sendTestEmail}
                disabled={!status?.configured || sendTest.isPending || !EMAIL_RE.test(testTo.trim())}
                className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
              >
                <Send className="h-3.5 w-3.5" />{sendTest.isPending ? t('common.loading') : t('notifications.sendTest')}
              </button>
            </div>
          </div>

          {testResult && (
            <div className="border-t border-gray-100 px-5 py-4 text-sm dark:border-gray-800">
              <p className="font-medium text-gray-800 dark:text-gray-200">{t('notifications.testResult.title')}</p>
              <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
                {[
                  ['sentTo', testResult.sentTo],
                  ['envelopeFrom', testResult.envelopeFrom],
                  ['server', testResult.host ? `${testResult.host}:${testResult.port}` : ''],
                  ['accepted', (testResult.accepted ?? []).join(', ')],
                  ['rejected', (testResult.rejected ?? []).join(', ')],
                  ['serverReply', testResult.serverReply],
                  ['messageId', testResult.messageId],
                ].filter(([, v]) => v).map(([k, v]) => (
                  <div key={k} className="contents">
                    <dt className="text-gray-500 dark:text-gray-400">{t(`notifications.testResult.${k}`)}</dt>
                    <dd className="break-all font-mono text-gray-800 dark:text-gray-200">{v}</dd>
                  </div>
                ))}
              </dl>
              <p className="mt-3 text-xs text-gray-500 dark:text-gray-400">{t('notifications.testResult.hint')}</p>
            </div>
          )}
        </div>

        {mailSettings && (
          <MailServerCard key={`${mailSettings.source}-${mailSettings.updatedAt}`} settings={mailSettings} />
        )}

        <div className="rounded-lg border border-gray-200 bg-white shadow-sm dark:border-gray-700 dark:bg-gray-900">
          <div className="border-b border-gray-100 px-5 py-3 dark:border-gray-800">
            <h2 className="text-xs font-semibold uppercase tracking-wide text-gray-400 dark:text-gray-500">{t('notifications.recipients')}</h2>
          </div>

          {error ? (
            <div className="p-5"><ErrorAlert message={errMsg(error) || t('notifications.failed')} /></div>
          ) : recipients.length === 0 ? (
            <EmptyState title={t('notifications.emptyTitle')} description={t('notifications.emptyDesc')} />
          ) : (
            <ul className="divide-y divide-gray-100 dark:divide-gray-800">
              {recipients.map(r => (
                <li key={r.id} className="flex items-center gap-4 px-5 py-3">
                  <div className="min-w-0 flex-1">
                    <p className={`truncate text-sm font-medium ${r.isActive ? 'text-gray-800 dark:text-gray-200' : 'text-gray-400 dark:text-gray-500'}`}>
                      {r.name || r.email}
                    </p>
                    <p className="truncate text-xs text-gray-500 dark:text-gray-400">
                      {r.name ? `${r.email} · ` : ''}{r.isUser ? t('notifications.userAccount') : t('notifications.externalAddress')}
                      {r.userInactive && <span className="ms-2 text-amber-600 dark:text-amber-400">{t('notifications.accountInactive')}</span>}
                    </p>
                  </div>
                  <Toggle
                    enabled={r.isActive}
                    onChange={() => updateRecipient.mutate({ id: r.id, isActive: !r.isActive }, { onError })}
                    disabled={updateRecipient.isPending}
                    label={t('notifications.pauseResume')}
                  />
                  <button
                    onClick={() => setToRemove(r)}
                    className="rounded p-1.5 text-gray-400 hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-900/20"
                    aria-label={t('common.delete')}
                    title={t('common.delete')}
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </li>
              ))}
            </ul>
          )}

          <div className="space-y-4 border-t border-gray-100 px-5 py-4 dark:border-gray-800">
            <div>
              <p className="mb-1.5 text-sm font-medium text-gray-700 dark:text-gray-300">{t('notifications.addUser')}</p>
              <div className="flex items-center gap-2">
                <SearchableSelect
                  className="flex-1"
                  options={userOptions}
                  value={userId}
                  onChange={setUserId}
                  placeholder={t('notifications.pickUser')}
                  searchPlaceholder={t('common.search')}
                />
                <button
                  onClick={addUser}
                  disabled={!userId || addRecipient.isPending}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-brand-600 px-3 py-2 text-sm font-medium text-white hover:bg-brand-700 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <UserPlus className="h-4 w-4" />{t('notifications.add')}
                </button>
              </div>
            </div>

            <form onSubmit={addExternal}>
              <p className="mb-1.5 text-sm font-medium text-gray-700 dark:text-gray-300">{t('notifications.addExternal')}</p>
              <div className="flex flex-wrap items-start gap-2">
                <div className="min-w-[14rem] flex-1">
                  <input
                    type="email"
                    value={email}
                    onChange={e => { setEmail(e.target.value); setEmailError('') }}
                    placeholder={t('notifications.emailPlaceholder')}
                    className={inputCls}
                  />
                  {emailError && <p className="mt-1 text-xs text-red-500">{emailError}</p>}
                </div>
                <input
                  value={name}
                  onChange={e => setName(e.target.value)}
                  placeholder={t('notifications.namePlaceholder')}
                  className={`${inputCls} w-48`}
                />
                <button
                  type="submit"
                  disabled={!email.trim() || addRecipient.isPending}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-brand-600 px-3 py-2 text-sm font-medium text-white hover:bg-brand-700 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <UserPlus className="h-4 w-4" />{t('notifications.add')}
                </button>
              </div>
            </form>
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={!!toRemove}
        onClose={() => setToRemove(null)}
        onConfirm={() => removeRecipient.mutate(toRemove.id, { onSuccess: () => setToRemove(null), onError })}
        title={t('notifications.removeTitle')}
        description={t('notifications.removeDesc', { who: toRemove?.name || toRemove?.email || '' })}
        loading={removeRecipient.isPending}
      />
    </div>
  )
}
