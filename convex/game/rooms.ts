import { v } from "convex/values";
import { internalMutation, mutation, query } from "../_generated/server";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { containsHateSpeech } from "./contentFilter";
import { presence } from "../presence";
import { removeScreenPresence } from "../screens";
import { cleanVisitorId, recordVisitorPlayed } from "../siteStats";
import { kickTallies, leavePublicRoom } from "./publicRooms";
import { hashSeatKey, isValidSeatKey, mayTakeOverSeat } from "./roomOps";
import { CLOSE_LEAVE_DELAY_MS, PRIVATE_CLOSE_LEAVE_DELAY_MS, QUICK_PLAY_CAP } from "./quickPlayRules";

function now() {
  return Date.now();
}

// Player caps: free rooms are capped at 8; rooms hosted with the pro pack get a
// much higher cap (effectively unlimited for a party, while protecting the backend).
const FREE_PLAYER_CAP = 12;
const PRO_PLAYER_CAP = 50;
const MIN_SELECTED_PROMPTS = 5;
const MAX_SELECTED_PROMPTS = 50;
const MAX_CUSTOM_PROMPTS = 50;

export const hostGame = mutation({
  // visitorId: opaque client visitor id (optional; older clients omit it).
  args: { proToken: v.optional(v.string()), visitorId: v.optional(v.string()) },
  handler: async (ctx, { proToken, visitorId }) => {
    const code = await generateUniqueCode(ctx);

    // Pro pack: validate the buyer's token and flag the room (ad-free + raised cap).
    let hostPro = false;
    if (proToken) {
      const entitlement = await ctx.db
        .query("entitlements")
        .withIndex("by_token", (q) => q.eq("proToken", proToken))
        .first();
      hostPro = Boolean(entitlement?.active);
    }

    await ctx.db.insert("rooms", {
      code,
      phase: "lobby",
      currentRound: 1,
      currentPrompt: undefined,
      hostPlayerId: undefined,
      settings: {
        numberOfRounds: 3,
        roundLength: 60, // Song selection time limit (seconds), 0 = no limit
        snippetDuration: 30, // Audio playback duration, 0 = full song
        selectedPrompts: defaultPrompts,
        enablePromptVoting: true, // Let players vote to skip prompts
        anonymousMode: false, // Hide submitter names during rating
        hostPro, // Pro pack: ad-free room + raised player cap
      },
      createdAt: now(),
      lastActivityAt: now(),
    });

    // Track game creation
    const hostVisitorId = cleanVisitorId(visitorId);
    await ctx.scheduler.runAfter(0, internal.analytics.trackEvent, {
      eventType: "game_created",
      metadata: { roomCode: code, ...(hostVisitorId ? { visitorId: hostVisitorId } : {}) },
    });

    return { code };
  },
});

export const joinGame = mutation({
  // visitorId: opaque client visitor id (optional; older clients omit it).
  args: {
    code: v.string(),
    playerId: v.string(),
    connectionId: v.string(),
    name: v.string(),
    visitorId: v.optional(v.string()),
    // Seat key (see game/roomOps.ts). Required to reconnect to a Quick Play
    // seat; optional in private rooms, where it is stored when sent so that
    // seat can then only be taken over with it.
    seatKey: v.optional(v.string()),
    // How the player got here: an invite link (the join screen on a room
    // URL), the code box on the home page, or the QR on a room's shared
    // screen. Recorded on the join event.
    source: v.optional(v.union(v.literal("link"), v.literal("code"), v.literal("screen"))),
  },
  handler: async (ctx, { code, playerId, connectionId, name, visitorId, seatKey, source }) => {
    // Validate player name
    const trimmedName = name.trim();
    if (!trimmedName || trimmedName.length < 1 || trimmedName.length > 50) {
      return { success: false, message: "Name must be between 1 and 50 characters" };
    }
    if (containsHateSpeech(trimmedName)) {
      return { success: false, message: "Please choose a different name" };
    }
    if (seatKey !== undefined && !isValidSeatKey(seatKey)) {
      return { success: false, message: "Invalid player" };
    }

    const room = await getRoomByCodeInternal(ctx, code);
    if (!room) return { success: false, message: "Game code not found" };

    const players = await ctx.db
      .query("players")
      .withIndex("by_room", (q) => q.eq("roomCode", code))
      .collect();

    const isFirst = players.length === 0;

    // Enforce player cap (unless player is rejoining). Pro rooms get a raised cap.
    const existing = await ctx.db
      .query("players")
      .withIndex("by_player", (q) => q.eq("playerId", playerId).eq("roomCode", code))
      .unique();

    // Quick Play rooms seat new players only through the matchmaker (cap,
    // countdown and never-mid-game rules); reconnects take the path below.
    if (!existing && room.isPublic) {
      return { success: false, message: "Quick Play rooms can only be joined through Quick Play" };
    }

    const playerCap = room.settings?.hostPro ? PRO_PLAYER_CAP : FREE_PLAYER_CAP;
    if (!existing && players.length >= playerCap) {
      return { success: false, message: `Room is full (max ${playerCap} players)` };
    }

    // Locked room: block NEW joins. Existing players (reconnects) always allowed,
    // and rejoinGame requires an existing record — so the lock can't be bypassed.
    if (!existing && room.locked) {
      return { success: false, message: "This room is locked" };
    }

    if (existing) {
      // CONNECTION TAKEOVER: This player is rejoining from another tab/device
      // Deactivate the old connection and activate this new one. playerIds
      // are visible to everyone in the room, so a keyed seat also needs its
      // seat key.
      if (!(await mayTakeOverSeat(room, existing, seatKey))) {
        return { success: false, message: "Could not rejoin this game. Please refresh the page." };
      }
      const oldConnectionId = existing.connectionId;

      await ctx.db.patch(existing._id, {
        connectionId,           // Update to new connection ID
        name: trimmedName,      // Update name in case it changed
        connectedAt: now(),     // Record when this connection was established
        isActive: true,         // Mark this connection as active
      });

      await touchRoom(ctx, room._id);
      return {
        success: true,
        settings: room.settings,
        playerId,
        tookOver: true,              // Signal that we kicked another connection
        oldConnectionId              // Which connection was replaced
      } as const;
    } else {
      // New player joining for the first time
      const playerDocId = await ctx.db.insert("players", {
        roomCode: code,
        playerId,
        connectionId,
        ...(seatKey !== undefined ? { seatKeyHash: await hashSeatKey(seatKey) } : {}),
        name: trimmedName,
        isHost: isFirst,
        isReady: false,
        connectedAt: now(),
        isActive: true,
      });

      if (isFirst) {
        await ctx.db.patch(room._id, { hostPlayerId: playerDocId });
      }

      // Track player joined. visitorFirstSeen is its own table, read by no
      // room or player query, so this write invalidates no game subscription.
      const joinVisitorId = cleanVisitorId(visitorId);
      await ctx.scheduler.runAfter(0, internal.analytics.trackEvent, {
        eventType: "player_joined",
        metadata: {
          roomCode: code,
          playerId,
          ...(joinVisitorId ? { visitorId: joinVisitorId } : {}),
          ...(source ? { source } : {}),
        },
      });
      if (joinVisitorId) {
        await recordVisitorPlayed(ctx, joinVisitorId, new Date(now()).toISOString().slice(0, 10));
      }

      await touchRoom(ctx, room._id);
      return {
        success: true,
        settings: room.settings,
        playerId,
        tookOver: false
      } as const;
    }
  },
});

/**
 * Host seals/unseals the room. Locked = block NEW joins (reconnects still allowed).
 * Streamer-safe: get your people in, lock it, and a visible code can't be spam-joined.
 */
export const setRoomLock = mutation({
  args: { code: v.string(), playerId: v.string(), connectionId: v.string(), locked: v.boolean() },
  handler: async (ctx, { code, playerId, connectionId, locked }) => {
    const room = await getRoomByCodeInternal(ctx, code);
    if (!room) return { success: false, message: "Game code not found" };
    if (room.isPublic) return { success: false, message: "Quick Play rooms cannot be locked" };
    const host = await validateConnection(ctx, code, playerId, connectionId);
    if (!host || !host.isHost) return { success: false, message: "Only the host can lock the room" };
    await ctx.db.patch(room._id, { locked });
    await touchRoom(ctx, room._id);
    return { success: true, locked } as const;
  },
});

export const rejoinGame = mutation({
  args: { code: v.string(), playerId: v.string() },
  handler: async (ctx, { code, playerId }) => {
    const room = await getRoomByCodeInternal(ctx, code);
    if (!room) return { success: false, message: "Game not found" };
    const player = await ctx.db
      .query("players")
      .withIndex("by_player", (q) => q.eq("playerId", playerId).eq("roomCode", code))
      .unique();
    if (!player) return { success: false, message: "Player not found in game" };
    await touchRoom(ctx, room._id);
    return {
      success: true,
      phase: room.phase,
      currentRound: room.currentRound,
      settings: room.settings,
    };
  },
});

export const leaveGame = mutation({
  args: {
    code: v.string(),
    playerId: v.string(),
    connectionId: v.string(),
    // Sent by the client's pagehide beacon (a reload fires the same event as
    // a close). The seat is then released after a delay unless the page comes
    // back and calls resumeSeat: CLOSE_LEAVE_DELAY_MS for Quick Play,
    // PRIVATE_CLOSE_LEAVE_DELAY_MS for private rooms.
    onClose: v.optional(v.boolean()),
  },
  handler: async (ctx, { code, playerId, connectionId, onClose }) => {
    const room = await getRoomByCodeInternal(ctx, code);
    if (!room) return;

    const currentPlayer = await validateConnection(ctx, code, playerId, connectionId);
    if (!currentPlayer) {
      return { roomDeleted: false, message: "Connection issue. Please refresh the page." } as const;
    }

    if (onClose) {
      const closingAt = now();
      await ctx.db.patch(currentPlayer._id, { closingAt });
      if (room.isPublic) {
        await ctx.scheduler.runAfter(CLOSE_LEAVE_DELAY_MS, internal.quickPlay.leaveAfterClose, {
          code,
          playerId,
          closingAt,
        });
      } else {
        await ctx.scheduler.runAfter(PRIVATE_CLOSE_LEAVE_DELAY_MS, internal.game.rooms.leavePrivateAfterClose, {
          code,
          playerId,
          closingAt,
        });
      }
      return { roomDeleted: false, deferred: true } as const;
    }

    // Quick Play: no host to reassign; recompute the countdown or keep the
    // running game moving, and delete the room once empty.
    if (room.isPublic) {
      const { roomDeleted } = await leavePublicRoom(ctx, room, currentPlayer);
      return { roomDeleted } as const;
    }

    return await leavePrivateRoom(ctx, room, currentPlayer);
  },
});

/**
 * Removes a player from a private room: deletes the room once empty and
 * hands the host role to the longest-seated remaining player.
 */
async function leavePrivateRoom(ctx: any, room: Doc<"rooms">, leaving: Doc<"players">) {
  const code = room.code;
  await ctx.db.delete(leaving._id);
  await ctx.scheduler.runAfter(0, internal.analytics.trackEvent, {
    eventType: "player_left",
    metadata: { roomCode: code, playerId: leaving.playerId },
  });

  const remaining = await ctx.db
    .query("players")
    .withIndex("by_room", (q: any) => q.eq("roomCode", code))
    .collect();

  if (remaining.length === 0) {
    console.log(`[leaveGame] Room ${code} is now empty - deleting`);
    await deleteRoomAndData(ctx, room);
    return { roomDeleted: true } as const;
  }

  // Convex Ids are branded strings: compare them directly (`.id` does not
  // exist on them; `a.id === b.id` is undefined === undefined, always true).
  if (room.hostPlayerId && room.hostPlayerId === leaving._id) {
    const sortedRemaining = [...remaining].sort((a, b) => a._creationTime - b._creationTime);
    if (sortedRemaining[0]) {
      await ctx.db.patch(room._id, { hostPlayerId: sortedRemaining[0]._id });
      await ctx.db.patch(sortedRemaining[0]._id, { isHost: true });
    }
  }

  await touchRoom(ctx, room._id);
  return { roomDeleted: false } as const;
}

/**
 * Releases a private-room seat whose tab sent the close beacon, unless the
 * page came back since (resumeSeat, or a rejoin, cleared or replaced
 * closingAt).
 */
export const leavePrivateAfterClose = internalMutation({
  args: { code: v.string(), playerId: v.string(), closingAt: v.number() },
  handler: async (ctx, { code, playerId, closingAt }) => {
    const room = await getRoomByCodeInternal(ctx, code);
    if (!room || room.isPublic) return;
    const player = await getPlayer(ctx, code, playerId);
    if (!player || player.closingAt !== closingAt) return;
    await leavePrivateRoom(ctx, room, player);
  },
});

/**
 * The page is (still or again) open: cancel a pending close-leave in any
 * room. Called by the client when a game route mounts and when a page
 * returns from the back/forward cache. Writes only when a close is pending.
 */
export const resumeSeat = mutation({
  args: { code: v.string(), playerId: v.string(), connectionId: v.string() },
  handler: async (ctx, { code, playerId, connectionId }) => {
    const player = await validateConnection(ctx, code, playerId, connectionId);
    if (!player) return { success: false, message: "Connection issue. Please refresh the page." } as const;
    if (player.closingAt !== undefined) {
      await ctx.db.patch(player._id, { closingAt: undefined });
    }
    return { success: true } as const;
  },
});

export const kickPlayer = mutation({
  args: {
    code: v.string(),
    hostPlayerId: v.string(),
    hostConnectionId: v.string(),
    targetPlayerId: v.string()
  },
  handler: async (ctx, { code, hostPlayerId, hostConnectionId, targetPlayerId }) => {
    const room = await getRoomByCodeInternal(ctx, code);
    if (!room) {
      return { success: false, message: "Room not found" };
    }
    if (room.isPublic) {
      return { success: false, message: "Quick Play rooms remove players by vote" };
    }

    // Verify caller is the host
    const host = await validateConnection(ctx, code, hostPlayerId, hostConnectionId);
    if (!host || !host.isHost) {
      return { success: false, message: "Only the host can kick players" };
    }

    // Prevent host from kicking themselves
    if (hostPlayerId === targetPlayerId) {
      return { success: false, message: "You cannot kick yourself" };
    }

    // Verify target player exists
    const target = await getPlayer(ctx, code, targetPlayerId);
    if (!target) {
      return { success: false, message: "Player not found" };
    }

    // Remove the player
    await ctx.db.delete(target._id);

    // Check remaining players
    const remaining = await ctx.db
      .query("players")
      .withIndex("by_room", (q) => q.eq("roomCode", code))
      .collect();

    // If room is now empty, delete it
    if (remaining.length === 0) {
      console.log(`[kickPlayer] Room ${code} is now empty - deleting`);
      await deleteRoomAndData(ctx, room);
      return { success: true, roomDeleted: true };
    }

    await touchRoom(ctx, room._id);
    return { success: true, roomDeleted: false };
  },
});

/**
 * Reactive connection watcher (replaces the old 5s heartbeat polling).
 * The client sends ITS connectionId and gets back a status — the server never
 * returns the active connectionId itself, because that value is the only
 * credential guarding kick/settings/lock mutations (validateConnection) and
 * must not leak to a tab that no longer holds it.
 *
 * Returns 'ACTIVE' (this tab holds the connection), 'TAKEN_OVER' (another
 * tab/device took over), or null (player gone: kicked, or room deleted).
 * Read set is unchanged from the old shape (one player doc via by_player),
 * so invalidation behavior is identical and the subscription stays quiet.
 */
export const getPlayerConnection = query({
  args: { code: v.string(), playerId: v.string(), connectionId: v.string() },
  handler: async (ctx, { code, playerId, connectionId }) => {
    const player = await getPlayer(ctx, code, playerId);
    if (!player) return null;
    // Legacy rows may lack a connectionId; treat as not-taken-over (matches
    // the old client-side `connection.connectionId && mismatch` guard).
    if (!player.connectionId || player.connectionId === connectionId) {
      return "ACTIVE" as const;
    }
    return "TAKEN_OVER" as const;
  },
});

export const updatePlayerName = mutation({
  args: { code: v.string(), playerId: v.string(), connectionId: v.string(), name: v.optional(v.string()), isReady: v.optional(v.boolean()) },
  handler: async (ctx, { code, playerId, connectionId, name, isReady }) => {
    // Validate player name if provided
    if (name !== undefined) {
      const trimmedName = name.trim();
      if (!trimmedName || trimmedName.length < 1 || trimmedName.length > 50) {
        return { code: 'INVALID_NAME', message: 'Name must be between 1 and 50 characters' } as const;
      }
      if (containsHateSpeech(trimmedName)) {
        return { code: 'INVALID_NAME', message: 'Please choose a different name' } as const;
      }
    }

    // Validate connection (prevents stale tabs from updating after takeover)
    const player = await validateConnection(ctx, code, playerId, connectionId);
    if (!player) {
      return { code: 'CONNECTION_TAKEN_OVER' } as const;
    }

    await ctx.db.patch(player._id, {
      name: name ? name.trim() : player.name,
      isReady: typeof isReady === "boolean" ? isReady : player.isReady,
    });
    const room = await getRoomByCodeInternal(ctx, code);
    if (room) await touchRoom(ctx, room._id);
    return { code: 'OK' } as const;
  },
});

export const updateSettings = mutation({
  args: {
    code: v.string(),
    playerId: v.string(),
    connectionId: v.string(),
    numberOfRounds: v.number(),
    roundLength: v.number(), // 0 = no limit, else seconds for song selection
    snippetDuration: v.number(), // 0 = full song, else seconds for playback
    selectedPrompts: v.array(v.string()),
    enablePromptVoting: v.optional(v.boolean()), // default true - let players vote to skip prompts
    anonymousMode: v.optional(v.boolean()), // default false - hide submitter names during rating
    // Local play: the host's lobby shows the shared-screen address. Absent
    // (clients that predate it) keeps the room's current value.
    localPlay: v.optional(v.boolean()),
  },
  handler: async (ctx, { code, playerId, connectionId, numberOfRounds, roundLength, snippetDuration, selectedPrompts, enablePromptVoting, anonymousMode, localPlay }) => {
    // Validate settings
    if (numberOfRounds < 1 || numberOfRounds > 10) {
      return { success: false, message: "Number of rounds must be between 1 and 10" } as const;
    }
    // roundLength: 0 = no limit, or 15-300 seconds
    if (roundLength !== 0 && (roundLength < 15 || roundLength > 300)) {
      return { success: false, message: "Round length must be 0 (no limit) or between 15-300 seconds" } as const;
    }
    // snippetDuration: 0 = full song, or 15/30/45/60/90 seconds
    const validSnippetDurations = [0, 15, 30, 45, 60, 90];
    if (!validSnippetDurations.includes(snippetDuration)) {
      return { success: false, message: "Invalid snippet duration" } as const;
    }
    if (selectedPrompts.length < MIN_SELECTED_PROMPTS || selectedPrompts.length > MAX_SELECTED_PROMPTS) {
      return { success: false, message: `Must have between ${MIN_SELECTED_PROMPTS} and ${MAX_SELECTED_PROMPTS} prompts selected` } as const;
    }

    const room = await getRoomByCodeInternal(ctx, code);
    if (!room) {
      return { success: false, message: "Room not found" } as const;
    }
    if (room.isPublic) {
      return { success: false, message: "Quick Play rooms use fixed settings" } as const;
    }

    // Only host can change settings
    const player = await validateConnection(ctx, code, playerId, connectionId);
    if (!player) {
      return { success: false, message: "Player not found" } as const;
    }
    if (!player.isHost) {
      return { success: false, message: "Only the host can update settings" } as const;
    }

    await ctx.db.patch(room._id, {
      settings: {
        ...room.settings,
        numberOfRounds,
        roundLength,
        snippetDuration,
        selectedPrompts,
        enablePromptVoting: enablePromptVoting ?? true,
        anonymousMode: anonymousMode ?? false,
        ...(localPlay !== undefined ? { localPlay } : {}),
      },
      lastActivityAt: now(),
    });
    return { success: true } as const;
  },
});

export const getRoomByCode = query({
  args: { code: v.string() },
  handler: async (ctx, { code }) => {
    const room = await getRoomByCodeInternal(ctx, code);
    if (!room) return null;
    const players = await ctx.db
      .query("players")
      .withIndex("by_room", (q) => q.eq("roomCode", code))
      .collect();
    return { room: publicRoom(room, players), players: players.map(publicPlayer) };
  },
});

export const getPlayers = query({
  args: { code: v.string() },
  handler: async (ctx, { code }) => {
    const players = await ctx.db
      .query("players")
      .withIndex("by_room", (q) => q.eq("roomCode", code))
      .collect();
    return players.map(publicPlayer);
  },
});

// Custom prompts (shared across lobby)
export const getCustomPrompts = query({
  args: { code: v.string() },
  handler: async (ctx, { code }) => {
    const prompts = await ctx.db
      .query("customPrompts")
      .withIndex("by_room", (q) => q.eq("roomCode", code))
      .collect();
    return prompts.map((p) => p.text);
  },
});

export const addCustomPrompt = mutation({
  args: { code: v.string(), text: v.string(), createdBy: v.string() },
  handler: async (ctx, { code, text, createdBy }) => {
    const room = await getRoomByCodeInternal(ctx, code);
    if (!room) {
      return { success: false, message: "Room not found" } as const;
    }
    if (room.isPublic) {
      return { success: false, message: "Quick Play rooms use curated prompts only" } as const;
    }

    // Validate custom prompt length
    const trimmedText = text.trim();
    if (!trimmedText || trimmedText.length < 1 || trimmedText.length > 200) {
      return { success: false, message: "Prompt must be between 1 and 200 characters" } as const;
    }
    if (containsHateSpeech(trimmedText)) {
      return { success: false, message: "That prompt isn't allowed" } as const;
    }

    // Custom prompt pool cap. Round count stays capped separately, so a larger
    // pool only improves prompt variety across games.
    const allPrompts = await ctx.db
      .query("customPrompts")
      .withIndex("by_room", (q) => q.eq("roomCode", code))
      .collect();
    if (allPrompts.length >= MAX_CUSTOM_PROMPTS) {
      return { success: false, message: `Maximum custom prompts reached (${MAX_CUSTOM_PROMPTS})` } as const;
    }

    const playerPrompts = allPrompts.filter(p => p.createdBy === createdBy);

    // Rate limiting: 2 second cooldown per player
    const recentPrompt = playerPrompts.find(p => Date.now() - p.createdAt < 2000);
    if (recentPrompt) {
      return { success: false, message: "Please wait before adding another prompt" } as const;
    }

    // Check for duplicate
    const existing = await ctx.db
      .query("customPrompts")
      .withIndex("by_room_text", (q) => q.eq("roomCode", code).eq("text", trimmedText))
      .unique();
    if (existing) {
      return { success: false, message: "This prompt already exists" } as const;
    }

    await ctx.db.insert("customPrompts", {
      roomCode: code,
      text: trimmedText,
      createdBy,
      createdAt: Date.now(),
    });
    const selected = await includeCustomPromptsInSelectedPool(ctx, room, [trimmedText]);
    return { success: true, added: 1, selected } as const;
  },
});

export const addCustomPrompts = mutation({
  args: { code: v.string(), prompts: v.array(v.string()), createdBy: v.string() },
  handler: async (ctx, { code, prompts, createdBy }) => {
    const room = await getRoomByCodeInternal(ctx, code);
    if (!room) {
      return { success: false, message: "Room not found", added: 0, skipped: prompts.length, maxedOut: false, selected: 0 } as const;
    }
    if (room.isPublic) {
      return { success: false, message: "Quick Play rooms use curated prompts only", added: 0, skipped: prompts.length, maxedOut: false, selected: 0 } as const;
    }

    const allPrompts = await ctx.db
      .query("customPrompts")
      .withIndex("by_room", (q) => q.eq("roomCode", code))
      .collect();
    const existingTexts = new Set(allPrompts.map((p) => p.text));
    const nextPrompts: string[] = [];
    let skipped = 0;

    for (const prompt of prompts) {
      const text = prompt.trim();
      if (!text || text.length > 200) {
        skipped += 1;
        continue;
      }
      if (containsHateSpeech(text)) {
        skipped += 1;
        continue;
      }
      if (existingTexts.has(text) || nextPrompts.includes(text)) {
        skipped += 1;
        continue;
      }
      nextPrompts.push(text);
    }

    const remainingSlots = Math.max(0, MAX_CUSTOM_PROMPTS - allPrompts.length);
    const promptsToAdd = nextPrompts.slice(0, remainingSlots);
    const maxedOut = nextPrompts.length > promptsToAdd.length || remainingSlots === 0;

    for (const text of promptsToAdd) {
      await ctx.db.insert("customPrompts", {
        roomCode: code,
        text,
        createdBy,
        createdAt: Date.now(),
      });
    }
    const selected = await includeCustomPromptsInSelectedPool(ctx, room, promptsToAdd);

    return {
      success: true,
      added: promptsToAdd.length,
      skipped: skipped + Math.max(0, nextPrompts.length - promptsToAdd.length),
      maxedOut,
      selected,
    };
  },
});

export const removeCustomPrompt = mutation({
  args: { code: v.string(), text: v.string(), playerId: v.string(), connectionId: v.string() },
  handler: async (ctx, { code, text, playerId, connectionId }) => {
    // Only host can remove custom prompts
    const player = await validateConnection(ctx, code, playerId, connectionId);
    if (!player) {
      throw new Error("Player not found");
    }
    if (!player.isHost) {
      throw new Error("Only the host can remove prompts");
    }

    const existing = await ctx.db
      .query("customPrompts")
      .withIndex("by_room_text", (q) => q.eq("roomCode", code).eq("text", text))
      .unique();
    if (existing) {
      await ctx.db.delete(existing._id);
      const room = await getRoomByCodeInternal(ctx, code);
      if (room) {
        await ctx.db.patch(room._id, {
          settings: {
            ...room.settings,
            selectedPrompts: room.settings.selectedPrompts.filter((prompt: string) => prompt !== text),
          },
          lastActivityAt: now(),
        });
      }
    }
  },
});

async function generateUniqueCode(ctx: any): Promise<string> {
  const characters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  while (true) {
    let code = "";
    for (let i = 0; i < 6; i++) {
      code += characters.charAt(Math.floor(Math.random() * characters.length));
    }
    const existing = await getRoomByCodeInternal(ctx, code);
    if (!existing) return code;
  }
}

async function getRoomByCodeInternal(ctx: any, code: string) {
  return await ctx.db.query("rooms").withIndex("by_code", (q: any) => q.eq("code", code)).unique();
}

async function touchRoom(ctx: any, roomId: any) {
  await ctx.db.patch(roomId, { lastActivityAt: now() });
}

function publicPlayer(player: any) {
  return {
    _id: player._id,
    _creationTime: player._creationTime,
    roomCode: player.roomCode,
    playerId: player.playerId,
    name: player.name,
    isHost: player.isHost,
    isReady: player.isReady,
    connectedAt: player.connectedAt,
    isActive: player.isActive,
    submittedRounds: player.submittedRounds,
    // Quick Play: seated but still waiting for their first game (e.g. joined
    // during the auto-rematch countdown, so the finished game is not theirs).
    ...(player.waitingSince !== undefined ? { isWaiting: true } : {}),
  };
}

/**
 * Room as clients see it. Kick votes are reduced to anonymous per-target
 * tallies and the kicked list (raw playerIds) is withheld.
 */
function publicRoom(room: Doc<"rooms">, players: Doc<"players">[]) {
  const { kickVotes, kickedPlayerIds, ...rest } = room;
  void kickedPlayerIds;
  return {
    ...rest,
    // Quick Play rooms: the fixed seat count, for "Waiting for players (2/6)".
    ...(room.isPublic ? { playerCap: QUICK_PLAY_CAP, kickTallies: kickTallies(kickVotes, players) } : {}),
  };
}

async function includeCustomPromptsInSelectedPool(ctx: any, room: any, prompts: string[]) {
  const currentPrompts = Array.isArray(room.settings?.selectedPrompts)
    ? room.settings.selectedPrompts
    : [];
  const nextPrompts = [...currentPrompts];
  let selected = 0;

  for (const prompt of prompts) {
    if (nextPrompts.length >= MAX_SELECTED_PROMPTS) break;
    if (!nextPrompts.includes(prompt)) {
      nextPrompts.push(prompt);
      selected += 1;
    }
  }

  if (selected > 0) {
    await ctx.db.patch(room._id, {
      settings: {
        ...room.settings,
        selectedPrompts: nextPrompts,
      },
      lastActivityAt: now(),
    });
  } else {
    await touchRoom(ctx, room._id);
  }

  return selected;
}

/**
 * Deletes a room and all associated data (cascading delete)
 * Called when a room becomes empty or during cleanup
 */
async function deleteRoomAndData(ctx: any, room: any) {
  const code = room.code;

  // Delete all associated data in order
  const players = await ctx.db.query("players").withIndex("by_room", (q: any) => q.eq("roomCode", code)).collect();
  for (const player of players) {
    await ctx.db.delete(player._id);
  }

  const submissions = await ctx.db.query("submissions").withIndex("by_room_round", (q: any) => q.eq("roomCode", code)).collect();
  for (const submission of submissions) {
    await ctx.db.delete(submission._id);
  }

  const ratings = await ctx.db.query("ratings").withIndex("by_room_round", (q: any) => q.eq("roomCode", code)).collect();
  for (const rating of ratings) {
    await ctx.db.delete(rating._id);
  }

  const results = await ctx.db.query("roundResults").withIndex("by_room_round", (q: any) => q.eq("roomCode", code)).collect();
  for (const result of results) {
    await ctx.db.delete(result._id);
  }

  const customPrompts = await ctx.db.query("customPrompts").withIndex("by_room", (q: any) => q.eq("roomCode", code)).collect();
  for (const prompt of customPrompts) {
    await ctx.db.delete(prompt._id);
  }

  // Finally delete the room itself
  await ctx.db.delete(room._id);

  // Clear the room's presence state in the component too.
  await presence.removeRoom(ctx, code);
  await removeScreenPresence(ctx, code);

  console.log(`[deleteRoomAndData] Deleted room ${code} and all associated data`);
}

async function getPlayer(ctx: any, code: string, playerId: string) {
  return await ctx.db
    .query("players")
    .withIndex("by_player", (q: any) => q.eq("playerId", playerId).eq("roomCode", code))
    .unique();
}

async function validateConnection(ctx: any, code: string, playerId: string, connectionId: string) {
  const player = await getPlayer(ctx, code, playerId);
  if (!player) {
    console.log(`[validateConnection] Player ${playerId} not found in room ${code}`);
    return null;
  }
  if (player.connectionId !== connectionId) {
    console.log(`[validateConnection] Connection mismatch for ${playerId}. Expected: ${player.connectionId}, Got: ${connectionId}`);
    return null;
  }
  return player;
}

const defaultPrompts = [
  "This song makes me feel like the main character.",
  "The soundtrack to a late-night drive.",
  "This song makes me wanna text my ex (or block them).",
  "A song that defines high school memories.",
  "The perfect song to play while getting ready to go out.",
  "This song could start a mosh pit.",
  "A song that instantly boosts your confidence.",
  "This song would play in the background of my villain arc.",
  "A song that could make me cry on the right day.",
  "The ultimate cookout anthem.",
  "A song that just feels like summertime.",
  "This song is pure nostalgia.",
  "A song that makes you feel unstoppable.",
  "If life had a montage, this song would play in mine.",
  "A song that instantly hypes up the whole room.",
];
