const clientsByUser = new Map();
let realtimeChannel = null;

function addCreatorWorkUpdateClient(userId, response) {
  if (!userId || !response) return () => {};
  const clients = clientsByUser.get(userId) || new Set();
  clients.add(response);
  clientsByUser.set(userId, clients);

  return () => {
    clients.delete(response);
    if (!clients.size) clientsByUser.delete(userId);
  };
}

function publishCreatorWorkUpdate(userId, workId) {
  if (!userId || !workId) return;
  const clients = clientsByUser.get(userId);
  if (!clients) return;
  const message = `event: creator-work-update\ndata: ${JSON.stringify({ workId })}\n\n`;
  for (const response of clients) {
    if (response.destroyed || response.writableEnded) {
      clients.delete(response);
      continue;
    }
    response.write(message);
  }
  if (!clients.size) clientsByUser.delete(userId);
}

function startCreatorWorkUpdateRealtime(supabase) {
  if (realtimeChannel || !supabase?.channel) return realtimeChannel;
  realtimeChannel = supabase
    .channel("creator-work-update-sse")
    .on("postgres_changes", {
      event: "INSERT",
      schema: "public",
      table: "creator_work_update_notifications"
    }, ({ new: notice }) => {
      publishCreatorWorkUpdate(notice?.recipient_id, notice?.creator_work_id);
    })
    .subscribe((status, error) => {
      if (["CHANNEL_ERROR", "TIMED_OUT"].includes(status)) {
        console.warn("[creator-updates] Realtime subscription status:", status, error?.message || "");
      }
    });
  return realtimeChannel;
}

module.exports = {
  addCreatorWorkUpdateClient,
  startCreatorWorkUpdateRealtime
};
