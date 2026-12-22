import { liveRequest, merchantRequestHeaders, submitChurnSurvey } from "./api";
const API_BASE = typeof window !== 'undefined' ? window.location.origin : '';

export interface ApiResponse<T> {
  success: boolean;
  data?: T;
  error?: string;
}

async function fetchApi<T>(
  endpoint: string,
  options: RequestInit = {}
): Promise<ApiResponse<T>> {
  const url = new URL(endpoint, API_BASE).toString();

  try {
    const response = await fetch(url, {
      ...options,
      headers: {
        ...merchantRequestHeaders(),
        ...options.headers,
      },
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: response.statusText }));
      return {
        success: false,
        error: error.error || `HTTP ${response.status}`,
      };
    }

    const data = await response.json();
    return {
      success: true,
      data,
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    };
  }
}

async function giftRequest<T>(path: string, body?: unknown, merchant = true): Promise<ApiResponse<T>> {
  try { return { success: true, data: await liveRequest<T>(path, body, undefined, merchant) }; }
  catch (error) { return { success: false, error: error instanceof Error ? error.message : "Gift pass request failed" }; }
}
export const giftPassesApi = {
  createBatch(input: { plan_id: string; quantity: number; months: number }) {
    return giftRequest("/gift-passes/create", input);
  },
  confirmPayment(batchId: string, txHash: string) {
    return giftRequest("/gift-passes/confirm-payment", { batch_id: batchId, tx_hash: txHash });
  },
  claim(code: string, walletAddress: string, proof: { challenge_id: string; signed_transaction: string }) {
    return giftRequest("/gift-passes/claim", { code, wallet_address: walletAddress, wallet_proof: proof }, false);
  },
  listPasses() { return giftRequest("/gift-passes"); },
  revokeBatch(batchId: string) { return giftRequest("/gift-passes/revoke", { batch_id: batchId }); },
};

export const notificationsApi = {
  async listNotifications(merchantId: string, limit = 50, offset = 0, unreadOnly = false): Promise<ApiResponse<{ notifications: import('./merchant-notification-context').MerchantNotification[] }>> {
    return fetchApi<{ notifications: import('./merchant-notification-context').MerchantNotification[] }>(
      `/api/notifications?merchant_id=${merchantId}&limit=${limit}&offset=${offset}&unread_only=${unreadOnly}`,
      { method: 'GET' }
    );
  },

  async getUnreadCount(merchantId: string): Promise<ApiResponse<{ unread_count: number }>> {
    return fetchApi<{ unread_count: number }>(`/api/notifications/unread-count?merchant_id=${merchantId}`, {
      method: 'GET',
    });
  },

  async markAsRead(merchantId: string, notificationId?: string, markAllRead = false) {
    return fetchApi('/api/notifications/mark-read', {
      method: 'POST',
      body: JSON.stringify({
        merchant_id: merchantId,
        notification_id: notificationId,
        mark_all_read: markAllRead,
      }),
    });
  },

  async deleteNotification(merchantId: string, notificationId: string) {
    return fetchApi(`/api/notifications/${notificationId}?merchant_id=${merchantId}`, {
      method: 'DELETE',
    });
  },

  async getPreferences(merchantId: string) {
    return fetchApi(`/api/notifications/preferences?merchant_id=${merchantId}`, {
      method: 'GET',
    });
  },

  async updatePreferences(merchantId: string, eventTypes: string[]) {
    return fetchApi('/api/notifications/preferences', {
      method: 'POST',
      body: JSON.stringify({
        merchant_id: merchantId,
        event_types: eventTypes,
      }),
    });
  },
};

export const churnSurveyApi = {
  async submitResponse(input: {
    merchant_id: string;
    subscriber_wallet: string;
    plan_id?: string;
    reason: string;
    comment?: string;
    retention_accepted?: boolean;
  }) {
    try { return { success: true, data: await submitChurnSurvey(input) }; }
    catch (error) { return { success: false, error: error instanceof Error ? error.message : 'Could not submit survey' }; }
  },

  async getAggregates(
    merchantId: string,
    startDate?: string,
    endDate?: string
  ) {
    const params = new URLSearchParams({
      merchant_id: merchantId,
      ...(startDate && { start_date: startDate }),
      ...(endDate && { end_date: endDate }),
    });

    return fetchApi(`/api/churn-survey/aggregates?${params.toString()}`, {
      method: 'GET',
    });
  },

  async exportData(merchantId: string, startDate?: string, endDate?: string) {
    const params = new URLSearchParams({
      merchant_id: merchantId,
      ...(startDate && { start_date: startDate }),
      ...(endDate && { end_date: endDate }),
    });

    const url = new URL(`/api/churn-survey/export?${params.toString()}`, API_BASE).toString();
    const response = await fetch(url, { headers: merchantRequestHeaders() });

    if (!response.ok) {
      throw new Error(`Export failed: ${response.statusText}`);
    }

    return response.blob();
  },

  async getResponsesByReason(merchantId: string, reason: string) {
    return fetchApi(
      `/api/churn-survey/responses-by-reason?merchant_id=${merchantId}&reason=${encodeURIComponent(reason)}`,
      { method: 'GET' }
    );
  },
};
