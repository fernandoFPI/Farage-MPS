import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import client from '../client'

// Email notification when a cycle is confirmed (admin only)

export function useNotificationStatus() {
  return useQuery({
    queryKey: ['notifications', 'status'],
    queryFn: () => client.get('/api/notifications/status').then(r => r.data),
  })
}

export function useNotificationRecipients() {
  return useQuery({
    queryKey: ['notifications', 'recipients'],
    queryFn: () => client.get('/api/notifications/recipients').then(r => r.data),
  })
}

export function useAddRecipient() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body) => client.post('/api/notifications/recipients', body).then(r => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['notifications', 'recipients'] }),
  })
}

export function useUpdateRecipient() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, isActive }) => client.patch(`/api/notifications/recipients/${id}`, { isActive }).then(r => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['notifications', 'recipients'] }),
  })
}

export function useRemoveRecipient() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id) => client.delete(`/api/notifications/recipients/${id}`).then(r => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['notifications', 'recipients'] }),
  })
}

export function useSendTestEmail() {
  return useMutation({
    mutationFn: () => client.post('/api/notifications/test').then(r => r.data),
  })
}
