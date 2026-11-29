// The automatic mix engineer.
//
// Three jobs, all driven by the channel meters (~20 times a second):
//   1. Speech auto-mix: Dugan-style gain sharing across the speech mics (pastor,
//      announcements). The mic being talked into stays at its set level; the others
//      are turned down by how far they sit below the combined level, so the total
//      gain stays constant (less hiss, less feedback, no fighting mics).
//   2. Service modes: works out before-after / worship / talking over music / speaking
//      from which kinds of channels are active, with hold times so a pause between
//      songs doesn't flip the mode.
//   3. Mode actions: ducks the band and tracks under speech in "talking over music",
//      and mutes singer mics during a sermon (cuts their hiss and feedback risk),
//      unmuting them the moment music comes back.
//
//   4. Vocal riding (worship): keeps the lead singer on top. It learns each singer's and
//      the band's normal level; when the lead sinks below normal it brings them up (and,
//      if that isn't enough, the band down), and when they belt it eases them back.
//      Moves only as much as needed, within the limits of the chosen strength.
//
// Safety rules:
//   - Everything except vocal riding only turns channels DOWN from the level a person set
//     ("home"). Vocal riding may raise the lead singer's fader, but only a vocal mic, only
//     in worship, only while they're singing (back down within a fraction of a second when
//     they stop), never past the strength's limit, and never on a mic whose level starts
//     climbing by itself (feedback): that mic gets no boosts for a minute.
//   - A person always wins. Moving a fader (in this app, the X Air app, anywhere) sets
//     a new home level for that channel. Unmuting a channel it muted hands it back.
//   - Its state is saved. If the app restarts, every fader goes back to its home level
//     and anything it muted is unmuted before it carries on.

import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { paths, STRIP_IDS } from './xair/addresses.js';
import { dbToFloat, floatToDb } from './xair/faderLaw.js';
import { resolveRole } from './inventory.js';
import { ROLES } from './roles.js';

export const MODES = {
  walkin: { label: 'Before / after', hint: 'Music before and after the service' },
  worship: { label: 'Worship', hint: 'Band and singers' },
  talkover: { label: 'Talking over music', hint: 'Announcements, prayer, transitions' },
  speaking: { label: 'Speaking', hint: 'Sermon, announcements without music' },
  idle: { label: 'Quiet', hint: 'Nothing happening' },
};

const MIN_TARGET_DB = -30; // the most any automatic cut can take off a fader
const HUMAN_HOLD_MS = 4000; // after a person sets a fader, hands off it for this long
const DEFAULTS = {
  speechAutomix: true,
  duckMusic: true,
  muteSingersWhenSpeaking: true,
  autoModes: true,
  maxCutDb: 15, // gain sharing never turns a speech mic down more than this
  duckDb: 8, // how far the band and tracks come down under speech
  activeAboveFloorDb: 12, // a channel is "active" this far above its own noise floor…
  activeMinDb: -50, // …and above this absolute level
  modeHoldMs: { worship: 2500, talkover: 1500, speaking: 6000, walkin: 4000 },
  muteSingersAfterMs: 20000, // speaking this long before singer mics are muted
  speechHoldMs: 1500, // speech counts as active this long after the last word
  musicHoldMs: 4000, // music counts as active this long after the last note
  vocalHoldMs: 2500, // singing counts as active this long after the last line
  metersPostFader: false, // set true if the mixer's meters turn out to be post-fader
  ride: 'normal', // vocal riding: off | gentle | normal | strong
};

// How far vocal riding may move things (dB) and how much of the gap it closes.
export const RIDE_LEVELS = {
  gentle: { boost: 2, cut: 2, band: 2, amount: 0.6, label: 'Gentle' },
  normal: { boost: 4, cut: 4, band: 3, amount: 0.8, label: 'Normal' },
  strong: { boost: 6, cut: 6, band: 5, amount: 1, label: 'Strong' },
};
const RIDE_DEADBAND_DB = 1.5; // closer than this to normal: leave it
const RIDE_LEARN_MS = 8000; // singing this long before a singer's normal level is trusted
const RIDE_LEAD_HOLD_MS = 1500; // an automatically picked lead holds this long before another can take over
const FEEDBACK_RISE_DB = 6; // a boosted mic climbing this much in ~1 s while held up…
const FEEDBACK_BLOCK_MS = 60000; // …gets no boosts for this long
const FADER_CEILING_DB = 6; // riding never pushes a fader past +6 dB
const SECTION_LIGHT_DB = 1.5; // band under its level in verses (from the song section in ProPresenter)

const SPEECH_ROLES = new Set(['pastor', 'speech']);
const VOCAL_ROLES = new Set(['vocal']);
const MUSIC_GROUPS = new Set(['band', 'tracks']);
const NOISE_FLOOR_CAP_DB = -60; // a channel's hiss is never assumed louder than this
const MIN_STEP_DB = 0.25; // don't send fader moves smaller than this
const HUMAN_MOVE_TOLERANCE = 0.02; // fader float difference that counts as a person moving it

export class AutoMix extends EventEmitter {
  constructor({ state, client, roleStore, isLocked = () => false, isFading = () => false, stateFile = null, settings = {}, onAlert = () => {} }) {
    super();
    this.isFading = isFading;
    this.state = state;
    this.client = client;
    this.roleStore = roleStore;
    this.isLocked = isLocked;
    this.stateFile = stateFile;
    this.onAlert = onAlert;
    this.settings = { ...DEFAULTS, ...settings, modeHoldMs: { ...DEFAULTS.modeHoldMs, ...(settings.modeHoldMs ?? {}) } };
    this.enabled = false;

    this.ch = new Map(); // id -> { home, offsetDb, targetDb, lastSent, env, floor, lastActive }
    this.mode = 'idle';
    this.modeLocked = null; // a mode a person picked; null = automatic
    this.candidate = null;
    this.candidateSince = 0;
    this.speakingSince = 0;
    // Singer mics turned down in the room for the sermon: id -> the fader level to put back.
    // Done with the channel FADER, never the mute: with pre-fader sends the in-ear mixes are untouched.
    this.pulled = new Map();
    this.focus = new Map(); // song mix: channel id -> dB cut (0 or below), from the current song
    this.keepOpen = new Set(); // singers a person turned back up: left alone until the mode changes
    this.songLead = []; // the current song's lead singer channel(s), from the set
    this.names = {}; // channel id -> person's name, for the status line
    this.ride = { lead: null, leadSince: 0, voc: 0, band: 0, musicNormal: null, blocked: new Map(), note: null };
    this.lastSaveAt = 0;
    this.dirty = false;

    this.onChange = (e) => this.#onMixerChange(e);
    state.on('change', this.onChange);
  }

  // ---------- lifecycle ----------

  /** Start after the first full sync: undo anything a previous run left behind, then run. */
  start() {
    this.#restoreFromFile();
    this.enabled = true;
  }

  stop() {
    this.enabled = false;
    this.state.off('change', this.onChange);
  }

  /** Put every channel back where a person left it. Used on restart and when turned off. */
  releaseAll(reason = '') {
    for (const [id, c] of this.ch) {
      if (Math.abs(c.offsetDb) > 0.05 && c.home > 0) this.#sendFader(id, c.home);
      c.offsetDb = 0;
      c.targetDb = 0;
    }
    this.#restoreSingers();
    this.dirty = true;
    this.#save(true);
    if (reason) this.emit('note', reason);
  }

  // ---------- settings from the app ----------

  update(partial) {
    const before = { ...this.settings };
    for (const k of ['speechAutomix', 'duckMusic', 'muteSingersWhenSpeaking', 'autoModes', 'metersPostFader', 'songMix']) {
      if (typeof partial[k] === 'boolean') this.settings[k] = partial[k];
    }
    if (Number.isFinite(partial.duckDb)) this.settings.duckDb = Math.min(15, Math.max(2, partial.duckDb));
    if (Number.isFinite(partial.maxCutDb)) this.settings.maxCutDb = Math.min(25, Math.max(6, partial.maxCutDb));
    if (partial.ride === 'off' || RIDE_LEVELS[partial.ride]) this.settings.ride = partial.ride;
    // Turning a feature off hands its channels straight back.
    if (before.speechAutomix && !this.settings.speechAutomix) this.#releaseGroup('speech');
    if (before.duckMusic && !this.settings.duckMusic) this.#releaseGroup('music');
    if (before.muteSingersWhenSpeaking && !this.settings.muteSingersWhenSpeaking) this.#restoreSingers();
    return this.settings;
  }

  /** The current song's mix: { channelId: dB } cuts (0 = stands out). Empty map = no song.
   *  Optionally the lead singer's channel(s) and people's names per channel. */
  setFocus(cuts = {}, { lead = [], names = {} } = {}) {
    this.songLead = lead.map(String);
    this.names = names;
    this.focus = new Map(
      Object.entries(cuts)
        .filter(([, db]) => Number.isFinite(db))
        .map(([id, db]) => [String(id), Math.max(-24, Math.min(0, db))]),
    );
  }

  /**
   * Feedback caught on a mic: pull it down for a short while and give it no vocal-riding boost
   * for a minute.
   */
  feedbackPull(id, db = -3, ms = 10000, now = Date.now()) {
    this.fbPull ??= new Map();
    this.fbPull.set(String(id), { db, until: now + ms });
    this.ride.blocked.set(String(id), now + 60000);
  }

  /** The song section ProPresenter shows: 'light' (verse, intro…), 'full' (chorus, bridge…) or null. */
  setSection(kind, name = null) {
    this.section = kind === 'light' || kind === 'full' ? { kind, name } : null;
  }

  /** Something tells us a mode has started (e.g. a song button). Unlike setMode, doesn't lock it. */
  hintMode(mode) {
    if (!MODES[mode] || mode === 'idle' || this.modeLocked || this.settings.autoModes === false) return;
    this.#enterMode(mode, Date.now());
  }

  /** A person picks a mode (or null to go back to automatic). */
  setMode(mode) {
    if (mode === null || mode === 'auto') {
      this.modeLocked = null;
      return;
    }
    if (!MODES[mode] || mode === 'idle') return;
    this.modeLocked = mode;
    this.#enterMode(mode, Date.now());
  }

  /** A person moved a fader from this app. Same rule as a move from anywhere else. */
  humanFader(id, value) {
    const c = this.ch.get(id);
    if (!c) return false;
    this.#takeHumanLevel(c, value);
    return true;
  }

  /**
   * A person set this fader. What they set is what they want to hear now, so it becomes the
   * channel's level with nothing taken off (an old cut is dropped, not added back on top later),
   * and the auto-mix leaves it alone for a few seconds.
   */
  #takeHumanLevel(c, value) {
    c.home = value > 0 ? value : 0;
    c.offsetDb = 0;
    c.targetDb = 0;
    c.shareDb = 0;
    c.lastSent = value;
    c.heldUntil = (this.clock ?? Date.now()) + HUMAN_HOLD_MS;
    this.dirty = true;
  }

  // ---------- main loop ----------

  /** Call on every meter update. `now` is injectable for tests. */
  tick(now = Date.now()) {
    if (!this.enabled) return;
    this.clock = now;
    const groups = this.#classify();
    this.lastGroups = groups;
    this.#trackLevels(groups.all, now);

    const speechActive = groups.speech.some((id) => now - this.ch.get(id).lastActive < this.settings.speechHoldMs);
    const musicActive = groups.music.some((id) => now - this.ch.get(id).lastActive < this.settings.musicHoldMs);
    const vocalsActive = groups.vocal.some((id) => now - this.ch.get(id).lastActive < this.settings.vocalHoldMs);
    const walkinActive = groups.walkin.some((id) => this.state.strips[id].on && now - this.ch.get(id).lastActive < this.settings.musicHoldMs);
    // Someone talking on a singer's mic with no music (worship leader praying, closing words).
    const vocalTalking = vocalsActive && !musicActive;
    const talking = speechActive || vocalTalking;
    this.activity = { speechActive, musicActive, vocalsActive, walkinActive, vocalTalking };

    // Modes
    if (!this.modeLocked && this.settings.autoModes) {
      let want = this.mode;
      if (musicActive && (vocalsActive || !speechActive)) want = 'worship';
      else if (musicActive && speechActive) want = 'talkover';
      else if (talking) want = 'speaking';
      else if (walkinActive) want = 'walkin';
      // nothing active: keep the current mode (pauses between songs, between sentences)
      if (want !== this.mode) {
        if (this.candidate !== want) {
          this.candidate = want;
          this.candidateSince = now;
        } else if (now - this.candidateSince >= (this.settings.modeHoldMs[want] ?? 3000)) {
          this.#enterMode(want, now);
        }
      } else this.candidate = null;
    }

    // Speech auto-mix (gain sharing). Each speech target is rebuilt from scratch every frame, so
    // nothing applied on top of it (a feedback pull) can pile up from one frame to the next.
    const sharing = this.settings.speechAutomix && groups.speech.length >= 2;
    if (sharing) this.#gainShare(groups.speech, now);
    for (const id of groups.speech) {
      const c = this.ch.get(id);
      c.targetDb = sharing ? (c.shareDb ?? 0) : 0;
    }

    // Song mix: during worship, the current song's lead singer and lead instrument stand out
    // (everyone else sits back a little). Only cuts, never boosts; set by the set/song buttons.
    const focusOn = this.settings.songMix !== false && this.mode === 'worship';
    const focus = (id) => (focusOn ? (this.focus.get(id) ?? 0) : 0);

    // Ducking under speech
    const duck = this.settings.duckMusic && this.mode === 'talkover' && speechActive && musicActive ? -this.settings.duckDb : 0;
    // Vocal riding (worship only): how much to move the lead and the band right now.
    const ride = this.#ride(groups, now);
    // Verses leave room for the lead vocal: the band sits 1.5 dB under its level; choruses come back.
    const sectionDb = this.mode === 'worship' && this.section?.kind === 'light' ? -SECTION_LIGHT_DB : 0;
    for (const id of groups.music) this.ch.get(id).targetDb = Math.max(-24, duck + focus(id) + ride.band + sectionDb);
    for (const id of groups.vocal) if (!this.pulled.has(id)) this.ch.get(id).targetDb = focus(id) + (ride.lead === id ? ride.voc : 0);
    this.boostOk = ride.lead && ride.voc > 0 ? ride.lead : null;
    // Pre/post-service music comes down under a welcome or closing words, whatever the mode.
    const duckWalkin = this.settings.duckMusic && talking ? -this.settings.duckDb : 0;
    for (const id of groups.walkin) this.ch.get(id).targetDb = duckWalkin;

    // Singer mics during a sermon
    if (this.settings.muteSingersWhenSpeaking) {
      if (this.mode === 'speaking' && this.speakingSince && now - this.speakingSince >= this.settings.muteSingersAfterMs) {
        for (const id of groups.vocal) {
          const s = this.state.strips[id];
          const c = this.ch.get(id);
          const silentFor = now - c.lastActive;
          if (s.fader > 0 && !this.pulled.has(id) && !this.keepOpen.has(id) && silentFor >= this.settings.muteSingersAfterMs) {
            // Only a mic nobody has used for the whole wait is turned down.
            this.pulled.set(id, s.fader);
            this.#sendFader(id, 0);
          } else if (this.pulled.has(id) && silentFor < 300) {
            // Someone started talking into a mic we turned down: bring it straight back.
            // The meters read the input before the fader, so this sees them even while it's down.
            this.#restoreSinger(id);
            this.keepOpen.add(id);
            this.onAlert({ level: 'info', source: 'automix', message: `${s.name || `Ch ${id}`} started talking, so it's back up.` });
          }
        }
      } else if (this.mode !== 'speaking' && this.pulled.size) this.#restoreSingers();
    }

    // Feedback pulls on top of everything else, for their few seconds.
    if (this.fbPull?.size) {
      for (const [id, p] of this.fbPull) {
        if (now > p.until) this.fbPull.delete(id);
        else if (this.ch.has(id)) this.ch.get(id).targetDb = (this.ch.get(id).targetDb ?? 0) + p.db; // once, on this frame's fresh target
      }
    }

    // Move faders toward their targets
    const vocalsToMove = groups.vocal.filter((id) => !this.pulled.has(id));
    for (const id of [...groups.speech, ...groups.music, ...groups.walkin, ...vocalsToMove]) this.#apply(id, groups.speech.includes(id));
    this.#save(false, now);
  }

  // ---------- internals ----------

  #classify() {
    const g = { speech: [], vocal: [], music: [], walkin: [], all: [] };
    for (const id of STRIP_IDS) {
      const s = this.state.strips[id];
      if (!s.synced || this.isLocked(id) || this.isFading(id)) continue;
      const { role } = resolveRole(s, this.roleStore);
      const group = ROLES[role]?.group;
      let bucket = null;
      if (SPEECH_ROLES.has(role)) bucket = 'speech';
      else if (VOCAL_ROLES.has(role)) bucket = 'vocal';
      else if (role === 'walkin') bucket = 'walkin';
      else if (MUSIC_GROUPS.has(group)) bucket = 'music';
      if (!bucket) continue;
      g[bucket].push(id);
      g.all.push(id);
      if (!this.ch.has(id)) {
        this.ch.set(id, { home: s.fader, offsetDb: 0, targetDb: 0, lastSent: s.fader, env: -128, floor: -70, lastActive: 0 });
      }
    }
    // Channels that stopped being managed (renamed, role changed) are handed back.
    for (const id of [...this.ch.keys()]) {
      if (!g.all.includes(id)) {
        const c = this.ch.get(id);
        // A channel being faded (walk-in) belongs to the fade: don't jump it back first.
        if (!this.isFading(id) && Math.abs(c.offsetDb) > 0.05 && c.home > 0) this.#sendFader(id, c.home);
        this.ch.delete(id);
        if (this.pulled.has(id)) this.#restoreSinger(id);
      }
    }
    return g;
  }

  #trackLevels(ids, now) {
    for (const id of ids) {
      const c = this.ch.get(id);
      const s = this.state.strips[id];
      // Input level: meters are assumed pre-fader; if they're post-fader, take the fader back out.
      let level = s.levelDb;
      if (this.settings.metersPostFader && s.faderDb > -90) level -= s.faderDb;
      // Envelope: jumps up, falls ~40 dB/s.
      c.env = Math.max(level, c.env - 2);
      // Noise floor: drops straight to quiet moments, creeps up very slowly (~0.1 dB/s), and is
      // capped well below real sound, so a long steady pad or held note never becomes "silence".
      c.floor = Math.min(NOISE_FLOOR_CAP_DB, level < c.floor ? level : Math.min(c.floor + 0.005, level));
      c.level = level;
      if (c.env > this.settings.activeMinDb && c.env > c.floor + this.settings.activeAboveFloorDb) c.lastActive = now;
    }
  }

  #gainShare(ids, now) {
    const live = ids.filter((id) => this.state.strips[id].on);
    if (live.length < 2) {
      for (const id of ids) this.ch.get(id).shareDb = 0;
      return;
    }
    const anyoneTalking = live.some((id) => now - this.ch.get(id).lastActive < 250);
    if (!anyoneTalking) return; // last-mic hold: keep the last talker up between sentences
    let sum = 0;
    for (const id of live) sum += 10 ** (Math.max(this.ch.get(id).env, this.ch.get(id).floor) / 10);
    for (const id of live) {
      const c = this.ch.get(id);
      const share = 10 * Math.log10(10 ** (Math.max(c.env, c.floor) / 10) / sum);
      c.shareDb = Math.max(-this.settings.maxCutDb, Math.min(0, share));
    }
  }

  #apply(id, isSpeech) {
    const c = this.ch.get(id);
    if (!c || !(c.home > 0)) return; // fader all the way down: nothing to manage
    const s = this.state.strips[id];
    if (!s.on) return;
    if (c.heldUntil > (this.clock ?? Date.now())) return; // a person just set this fader: leave it with them for a moment
    c.targetDb = Math.max(MIN_TARGET_DB, c.targetDb); // never further down than this, whatever stacks up
    const up = c.targetDb > c.offsetDb;
    // Speech: open fast, close gently. Music duck: down in ~0.3 s, back up in ~1.5 s.
    // Music comes back up gently after speech, but fast when worship starts so the first notes aren't quiet.
    let rate = isSpeech ? (up ? 0.6 : 0.2) : up ? (this.mode === 'worship' ? 0.3 : 0.06) : 0.25;
    if (c.offsetDb > 0 && !up) rate = 0.5; // a boost comes off quickly
    else if (this.ride.lead === id) rate = up ? 0.12 : 0.15; // riding the lead: smooth, about half a second
    let next = c.offsetDb + (c.targetDb - c.offsetDb) * rate;
    if (Math.abs(c.targetDb - next) < 0.1) next = c.targetDb;
    // Never above the level a person set, except the lead singer while vocal riding brings them up.
    const ceiling = this.boostOk === id ? Math.min(RIDE_LEVELS[this.settings.ride]?.boost ?? 0, FADER_CEILING_DB - floatToDb(c.home)) : 0;
    next = Math.min(Math.max(0, ceiling), next);
    if (Math.abs(next - c.offsetDb) < 0.01) return;
    c.offsetDb = next;
    const value = dbToFloat(floatToDb(c.home) + c.offsetDb);
    if (Math.abs(floatToDb(value) - floatToDb(c.lastSent)) >= MIN_STEP_DB || next === c.targetDb) this.#sendFader(id, value);
  }

  /** Vocal riding: { lead, voc, band } for this moment. */
  #ride(groups, now) {
    const r = this.ride;
    const lv = RIDE_LEVELS[this.settings.ride];
    const none = { lead: null, voc: 0, band: 0 };
    // Learn every singer's normal level while they sing (slow), and their level right now (fast).
    for (const id of groups.vocal) {
      const c = this.ch.get(id);
      const singing = now - c.lastActive < 300 && c.level > c.floor + this.settings.activeAboveFloorDb;
      if (!singing) continue;
      c.short = c.short === undefined ? c.level : c.short * 0.8 + c.level * 0.2;
      // Normal level: learned quickly at first, then it only drifts over about a minute, so a quiet
      // verse is ridden up rather than becoming the new normal.
      const learnt = (c.learnMs ?? 0) >= RIDE_LEARN_MS;
      c.normal = c.normal === undefined ? c.level : c.normal + (c.level - c.normal) * (learnt ? 0.001 : 0.03);
      c.learnMs = (c.learnMs ?? 0) + (c.lastTick ? Math.min(200, now - c.lastTick) : 50);
      c.lastLoud = now;
      // Feedback watch: a mic that was boosted and whose level then climbs steadily for a second, never
      // dipping the way singing does between syllables.
      c.hist = [...(c.hist ?? []).filter((h) => now - h.t <= 1000), { t: now, db: c.level, up: c.offsetDb }];
      const h = c.hist;
      if (
        !(r.blocked.get(id) > now) &&
        h.length >= 12 &&
        now - h[0].t >= 900 &&
        h.some((x) => x.up > 0.5) &&
        c.level - h[0].db >= FEEDBACK_RISE_DB &&
        h.every((x, i) => i === 0 || x.db >= h[i - 1].db - 0.5)
      ) {
        r.blocked.set(id, now + FEEDBACK_BLOCK_MS);
        this.onAlert({ level: 'warn', source: 'automix', message: `${this.#nameOf(id)}'s level started climbing by itself (possible feedback), so it won't be turned up for a minute.` });
      }
    }
    for (const id of groups.vocal) this.ch.get(id).lastTick = now;
    // Band's level in the room (input + the fader a person set), learned slowly during worship.
    const musicNow = this.#powerSum(groups.music.filter((id) => now - this.ch.get(id).lastActive < 500).map((id) => this.ch.get(id).level + floatToDb(this.ch.get(id).home)));
    if (!lv || this.mode !== 'worship') {
      r.lead = null;
      r.note = null;
      return none;
    }
    if (musicNow !== null) r.musicNormal = r.musicNormal === null ? musicNow : r.musicNormal * 0.997 + musicNow * 0.003;

    // Who leads: the song's lead if they're singing, else whoever is singing out most against their own normal.
    const singingNow = groups.vocal.filter((id) => !this.pulled.has(id) && now - this.ch.get(id).lastActive < 400);
    let lead = this.songLead.find((id) => singingNow.includes(id)) ?? null;
    if (!lead && singingNow.length) {
      const best = singingNow.filter((id) => (this.ch.get(id).learnMs ?? 0) >= RIDE_LEARN_MS).sort((a, b) => this.#dev(b) - this.#dev(a))[0] ?? null;
      // Everyone singing about equally (a chorus): nobody is favoured.
      const close = singingNow.filter((id) => Math.abs(this.#dev(id) - this.#dev(best)) < 2).length;
      lead = r.lead && singingNow.includes(r.lead) && now - r.leadSince < RIDE_LEAD_HOLD_MS ? r.lead : close >= 3 ? null : best;
    }
    if (lead !== r.lead) {
      r.lead = lead;
      r.leadSince = now;
    }
    if (!lead) {
      r.note = singingNow.length >= 3 ? 'Everyone singing: nobody favoured' : null;
      return none;
    }
    const c = this.ch.get(lead);
    if ((c.learnMs ?? 0) < RIDE_LEARN_MS) {
      r.note = `Learning ${this.#nameOf(lead)}'s normal level…`;
      return { lead: null, voc: 0, band: 0 };
    }
    // How far the lead is from their normal, and how far the band is above its normal.
    const dev = this.#dev(lead);
    const bandOver = musicNow !== null && r.musicNormal !== null ? musicNow - r.musicNormal : 0;
    const gap = -dev + Math.max(0, bandOver); // dB the lead needs to come up to sit as usual
    let voc = 0;
    let band = 0;
    // Between phrases (a breath), hold everything where it is: no boost, and the band doesn't dip.
    const loudNow = now - (c.lastLoud ?? 0) < 300;
    if (gap > RIDE_DEADBAND_DB && !loudNow) return { lead, voc: 0, band: r.band ?? 0 };
    if (gap > RIDE_DEADBAND_DB) {
      const need = (gap - RIDE_DEADBAND_DB) * lv.amount;
      // Only while they're singing this instant, and not on a mic that showed signs of feedback.
      const boostOk = !(r.blocked.get(lead) > now) && now - (c.lastLoud ?? 0) < 300;
      voc = boostOk ? Math.min(lv.boost, need) : 0;
      band = -Math.min(lv.band, need - voc); // whatever the vocal can't make up, the band gives
    } else if (gap < -RIDE_DEADBAND_DB) {
      voc = -Math.min(lv.cut, (-gap - RIDE_DEADBAND_DB) * lv.amount); // belting: ease them back
    }
    if (voc > 0 && now - (c.lastLoud ?? 0) >= 300) voc = 0;
    r.voc = voc;
    r.band = band;
    return { lead, voc, band };
  }

  /** How far a singer is from their own normal level right now (dB). */
  #dev(id) {
    const c = id && this.ch.get(id);
    return c && c.short !== undefined && c.normal !== undefined ? c.short - c.normal : 0;
  }

  #powerSum(dbs) {
    if (!dbs.length) return null;
    return 10 * Math.log10(dbs.reduce((a, d) => a + 10 ** (d / 10), 0));
  }

  #nameOf(id) {
    return this.names[id] || this.state.strips[id]?.name || (id === 'aux' ? 'Aux' : `Ch ${id}`);
  }

  /** What the auto-mix is doing right now, in plain sentences. */
  describe() {
    const out = [];
    const off = (id) => this.ch.get(id)?.offsetDb ?? 0;
    const fmt = (db) => `${db > 0 ? '+' : '−'}${Math.abs(db).toFixed(1).replace(/\.0$/, '')} dB`;
    const groups = this.lastGroups ?? { speech: [], vocal: [], music: [], walkin: [], all: [] };
    if (this.pulled.size) out.push(`Singers' mics down in the room for the sermon (${[...this.pulled.keys()].map((id) => this.#nameOf(id)).join(', ')})`);
    if (this.mode === 'worship') {
      const r = this.ride;
      const band = Math.min(0, ...groups.music.map((id) => off(id) - (this.focus.get(id) ?? 0)));
      if (r.lead && (Math.abs(off(r.lead) - (this.focus.get(r.lead) ?? 0)) >= 0.5 || band <= -0.5)) {
        const v = off(r.lead) - (this.focus.get(r.lead) ?? 0);
        const bits = [Math.abs(v) >= 0.5 ? `${this.#nameOf(r.lead)} ${fmt(v)}` : null, band <= -0.5 ? `band ${fmt(band)}` : null].filter(Boolean);
        out.push(`${v < -0.5 && band > -0.5 ? `${this.#nameOf(r.lead)} is belting, easing back` : `Keeping ${this.#nameOf(r.lead)} on top`}: ${bits.join(', ')}`);
      } else if (r.lead) out.push(`${this.#nameOf(r.lead)} leading: sitting right, no change needed`);
      else if (r.note) out.push(r.note);
      if (this.section) out.push(this.section.kind === 'light' ? `${this.section.name || 'Verse'}: band −${SECTION_LIGHT_DB} dB to leave room for the vocal` : `${this.section.name || 'Chorus'}: full band`);
      if (this.settings.songMix !== false && this.focus.size && [...this.focus.values()].some((v) => v < 0)) out.push('Song mix on: lead forward, harmonies and others back');
    }
    if (this.mode === 'talkover' || this.mode === 'walkin') {
      const ducked = [...groups.music, ...groups.walkin].filter((id) => off(id) < -1);
      if (ducked.length) out.push(`Music ${fmt(Math.min(...ducked.map(off)))} under the talking`);
    }
    if (this.settings.speechAutomix && groups.speech.length >= 2) {
      const up = groups.speech.filter((id) => off(id) > -1 && Date.now() - this.ch.get(id).lastActive < 1500);
      if (up.length === 1) out.push(`${this.#nameOf(up[0])} talking: other speech mics down`);
    }
    if (!out.length) out.push(this.mode === 'idle' ? 'Waiting for the service to start' : 'Listening: nothing needs adjusting');
    return out;
  }

  #sendFader(id, value) {
    const c = this.ch.get(id);
    if (c) c.lastSent = value;
    const s = this.state.strips[id];
    s.fader = value;
    s.faderDb = floatToDb(value);
    this.client.setFloat(paths.fader(id), value);
    this.dirty = true;
  }

  /** Put one turned-down singer back, unless a person has moved that fader since. */
  #restoreSinger(id) {
    const from = this.pulled.get(id);
    this.pulled.delete(id);
    const s = this.state.strips[id];
    if (from > 0 && s && s.fader <= HUMAN_MOVE_TOLERANCE) this.#sendFader(id, from);
    this.dirty = true;
  }

  #restoreSingers() {
    for (const id of [...this.pulled.keys()]) this.#restoreSinger(id);
  }

  #homeFrom(value, offsetDb) {
    if (value <= 0) return 0;
    return dbToFloat(Math.min(10, floatToDb(value) - offsetDb));
  }

  #onMixerChange({ id, field }) {
    if (!id || !this.ch.has(id)) return;
    const c = this.ch.get(id);
    const s = this.state.strips[id];
    if (field === 'fader' && Math.abs(s.fader - c.lastSent) > HUMAN_MOVE_TOLERANCE && this.pulled.has(id)) {
      // Someone brought up a singer we'd turned down: they're in charge of it now.
      this.pulled.delete(id);
      this.keepOpen.add(id);
      c.lastSent = s.fader;
      this.dirty = true;
      return;
    }
    if (field === 'fader' && Math.abs(s.fader - c.lastSent) > HUMAN_MOVE_TOLERANCE) {
      // Someone moved it: that's the new level this channel should sit at.
      this.#takeHumanLevel(c, s.fader);
    }
  }

  #enterMode(mode, now) {
    if (mode === this.mode) return;
    this.ride.lead = null;
    const from = this.mode;
    this.mode = mode;
    this.candidate = null;
    this.speakingSince = mode === 'speaking' ? now : 0;
    this.keepOpen.clear();
    if (mode !== 'speaking') this.#restoreSingers();
    this.emit('mode', { mode, from, auto: !this.modeLocked });
  }


  #releaseGroup(which) {
    const groups = this.#classify();
    for (const id of which === 'speech' ? groups.speech : groups.music) {
      const c = this.ch.get(id);
      if (Math.abs(c.offsetDb) > 0.05 && c.home > 0) this.#sendFader(id, c.home);
      c.offsetDb = 0;
      c.targetDb = 0;
    }
  }

  // ---------- persistence (so a restart never leaves anything stuck) ----------

  #save(force = false, now = Date.now()) {
    if (!this.stateFile || !this.dirty) return;
    if (!force && now - this.lastSaveAt < 1000) return;
    this.lastSaveAt = now;
    this.dirty = false;
    const data = {
      savedAt: new Date().toISOString(),
      homes: Object.fromEntries([...this.ch].map(([id, c]) => [id, { home: c.home, offsetDb: c.offsetDb }])),
      pulled: Object.fromEntries(this.pulled),
    };
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      fs.writeFileSync(this.stateFile, JSON.stringify(data));
    } catch {
      /* best effort */
    }
  }

  #restoreFromFile() {
    if (!this.stateFile) return;
    let data;
    try {
      data = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
    } catch {
      return;
    }
    let restored = 0;
    for (const [id, { home, offsetDb }] of Object.entries(data.homes ?? {})) {
      const s = this.state.strips[id];
      if (!s || !(home > 0) || Math.abs(offsetDb) < 0.05) continue;
      // Only put it back if nobody has moved it since: the fader is still where we left it.
      const leftAt = dbToFloat(floatToDb(home) + offsetDb);
      if (Math.abs(s.fader - leftAt) <= HUMAN_MOVE_TOLERANCE) {
        s.fader = home;
        s.faderDb = floatToDb(home);
        this.client.setFloat(paths.fader(id), home);
        restored++;
      }
    }
    for (const [id, from] of Object.entries(data.pulled ?? {})) {
      const s = this.state.strips[id];
      // Still down where we left it: put it back. If someone moved it, leave it.
      if (s && from > 0 && s.fader <= HUMAN_MOVE_TOLERANCE) {
        s.fader = from;
        s.faderDb = floatToDb(from);
        this.client.setFloat(paths.fader(id), from);
        restored++;
      }
    }
    try {
      fs.unlinkSync(this.stateFile);
    } catch {
      /* gone already */
    }
    if (restored) this.onAlert({ level: 'info', source: 'automix', message: `Put ${restored} channel${restored > 1 ? 's' : ''} back where they were before the restart.` });
  }

  /** The level a person set for this channel, before any auto-mix cut (dB), or null. */
  homeDb(id) {
    const c = this.ch.get(id);
    return c && c.home > 0 ? floatToDb(c.home) : null;
  }

  // ---------- for the app ----------

  status() {
    const chans = [...this.ch].map(([id, c]) => ({
      id,
      name: this.state.strips[id]?.name ?? '',
      offsetDb: Math.round(c.offsetDb * 10) / 10,
      active: Date.now() - c.lastActive < 1500,
      mutedByAuto: this.pulled.has(id), // turned down in the room for the sermon
    }));
    return {
      enabled: this.enabled,
      mode: this.mode,
      modeLabel: MODES[this.mode].label,
      modeLocked: this.modeLocked,
      candidate: this.candidate,
      settings: {
        speechAutomix: this.settings.speechAutomix,
        duckMusic: this.settings.duckMusic,
        muteSingersWhenSpeaking: this.settings.muteSingersWhenSpeaking,
        autoModes: this.settings.autoModes,
        songMix: this.settings.songMix !== false,
        duckDb: this.settings.duckDb,
        ride: this.settings.ride,
      },
      now: this.describe(),
      activity: this.activity ?? {},
      channels: chans,
      modes: Object.fromEntries(Object.entries(MODES).filter(([k]) => k !== 'idle').map(([k, v]) => [k, v])),
    };
  }
}
