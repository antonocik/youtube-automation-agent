const crypto = require('crypto');
const { Logger } = require('./logger');

const STATE_TTL_MS = 10 * 60 * 1000;
const CHANNEL_CACHE_MS = 5 * 60 * 1000;

// The dashboard connects a channel from the browser, so the OAuth `state` value
// doubles as the only credential the public callback route has. It carries the
// workspace id and expires quickly.
class YouTubeOAuthService {
  constructor(options = {}) {
    this.logger = options.logger || new Logger('YouTubeOAuth');
    this.pending = new Map();
    this.channelCache = new Map();
  }

  prune(now = Date.now()) {
    for (const [state, entry] of this.pending) {
      if (entry.expiresAt <= now) this.pending.delete(state);
    }
  }

  start(credentials, { workspaceId = 'default', redirectUri } = {}) {
    if (redirectUri) {
      const current = credentials.getYouTubeClientConfig();
      if (redirectUri !== current.redirectUri) {
        this.logger.info(`Redirect URI changed to ${redirectUri} before authorization`);
      }
    }
    this.prune();
    const state = crypto.randomBytes(24).toString('hex');
    const { authUrl } = credentials.createYouTubeAuthUrl(state);
    this.pending.set(state, { workspaceId, createdAt: Date.now(), expiresAt: Date.now() + STATE_TTL_MS });
    return { authUrl, state, expiresInSeconds: STATE_TTL_MS / 1000 };
  }

  consumeState(state) {
    this.prune();
    const entry = this.pending.get(state);
    if (!entry) {
      const error = new Error('This authorization link expired or was not started from this dashboard. Start the connection again.');
      error.status = 400;
      error.code = 'YOUTUBE_STATE_INVALID';
      throw error;
    }
    this.pending.delete(state);
    return entry;
  }

  async complete(credentials, { code, state }) {
    const entry = this.consumeState(state);
    await credentials.exchangeYouTubeCode(code);
    this.channelCache.delete(entry.workspaceId);
    const channel = await this.channel(credentials).catch(() => null);
    return { workspaceId: entry.workspaceId, channel };
  }

  async completeWithCode(credentials, { code, workspaceId = 'default' }) {
    await credentials.exchangeYouTubeCode(code);
    this.channelCache.delete(workspaceId);
    const channel = await this.channel(credentials).catch(() => null);
    return { workspaceId, channel };
  }

  async channel(credentials) {
    const key = credentials.workspaceId || 'default';
    const cached = this.channelCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.channel;
    const youtube = credentials.getYouTubeClient();
    const response = await youtube.channels.list({ part: 'snippet,statistics', mine: true, maxResults: 1 });
    const item = response.data?.items?.[0] || null;
    const channel = item
      ? {
        id: item.id,
        title: item.snippet?.title || null,
        customUrl: item.snippet?.customUrl || null,
        subscribers: Number(item.statistics?.subscriberCount || 0),
        videos: Number(item.statistics?.videoCount || 0)
      }
      : null;
    this.channelCache.set(key, { channel, expiresAt: Date.now() + CHANNEL_CACHE_MS });
    return channel;
  }

  async status(credentials) {
    const status = credentials.getYouTubeConnectionStatus();
    let channel = null;
    let error = null;
    if (status.connected) {
      try {
        channel = await this.channel(credentials);
      } catch (cause) {
        status.connected = false;
        error = cause.message;
      }
    }
    if (!channel && status.connected && !error) error = 'The authorized account exposes no YouTube channel';
    return { ...status, channel, error };
  }

  async disconnect(credentials) {
    await credentials.clearYouTubeTokens();
    this.channelCache.delete(credentials.workspaceId || 'default');
    return credentials.getYouTubeConnectionStatus();
  }
}

module.exports = { YouTubeOAuthService, STATE_TTL_MS };
