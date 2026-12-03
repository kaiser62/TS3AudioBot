// TS3AudioBot Sender for Spicetify
// Right-click tracks (multi-select works), an album, a playlist, Liked Songs or an artist -> "Play on TS bot" / "Queue on TS bot".
// The bot can't stream Spotify, so each track is sent as "artist - title" and the bot plays the top YouTube result.
// Needs the fork's `search first play|add` commands (TS3AudioBot >= 0.12.11 of kaiser62/TS3AudioBot).
// @ts-check
(async function ts3audiobot() {
	while (!Spicetify?.ContextMenu || !Spicetify?.Player || !Spicetify?.URI || !Spicetify?.PopupModal || !Spicetify?.CosmosAsync) {
		await new Promise((r) => setTimeout(r, 300));
	}

	// ---------- settings ----------
	const KEY = "ts3audiobot:settings";
	// searchSuffix is appended to every YouTube search: "lyrics" favours plain audio uploads over music videos with
	// intros/skits, "explicit" favours uncensored versions. Empty turns it off.
	const DEFAULTS = { baseUrl: "", uid: "", token: "", botId: 0, searchSuffix: "lyrics explicit" };
	let cfg = { ...DEFAULTS };
	try { cfg = { ...DEFAULTS, ...JSON.parse(Spicetify.LocalStorage.get(KEY) || "{}") }; } catch (_) {}
	const save = () => Spicetify.LocalStorage.set(KEY, JSON.stringify(cfg));
	let bots = [];
	// cap for playlists / albums / Liked Songs: each track is one bot request, sent one at a time
	const MAX_TRACKS = 500;

	const notify = (text, isError = false) => Spicetify.showNotification("TS3AudioBot: " + text, isError, isError ? 7000 : 3500);

	// ---------- API ----------
	async function api(path, conf = cfg) {
		if (!conf.baseUrl) throw new Error("Set the server URL in TS3AudioBot settings first.");
		const headers = {};
		if (conf.uid && conf.token) headers.Authorization = "Basic " + btoa(unescape(encodeURIComponent(conf.uid + ":" + conf.token)));
		const ctl = new AbortController();
		const timer = setTimeout(() => ctl.abort(), 60000);
		let r;
		try {
			r = await fetch(conf.baseUrl.replace(/\/+$/, "") + "/api" + path, { headers, signal: ctl.signal });
		} catch (e) {
			const err = new Error(e.name === "AbortError" ? "Bot server did not answer in time." : "Cannot reach the bot server.");
			err.network = true;
			throw err;
		} finally { clearTimeout(timer); }
		const text = await r.text();
		let body = null;
		try { body = text ? JSON.parse(text) : null; } catch (_) { body = text; }
		if (r.ok) return body;
		const msg = (body && body.ErrorMessage) || `HTTP ${r.status}`;
		const err = new Error(r.status === 401 ? `${msg} (check your UID/token in settings)` : msg);
		err.status = r.status;
		throw err;
	}
	// Same escaping as the official web interface: encodeURIComponent plus parentheses.
	const seg = (s) => "/" + encodeURIComponent(s).replace(/\(/g, "%28").replace(/\)/g, "%29");
	const onBot = (id, ...cmd) => `/bot/use/${id}/(${cmd.map(seg).join("")})`;
	const botName = (id) => (bots.find((b) => b.Id === id) || {}).Name || `bot ${id}`;
	const loadBots = async () => { const list = await api("/bot/list"); return (bots = Array.isArray(list) ? list : []); };

	// ---------- Spotify metadata ----------
	const idOf = (uri) => {
		if (!uri) return "";
		if (typeof uri === "string") return uri.split(":").pop().split("?")[0];
		return uri.id || uri.getBase62Id?.() || String(uri);
	};

	const playlistIdOf = (uri) => {
		if (!uri) return "";
		const s = String(uri);
		const m = s.match(/playlist[/:]([a-zA-Z0-9]+)/);
		if (m) return m[1];
		return s.split(":").pop().split("?")[0];
	};

	function query(t) {
		if (!t) return "";
		if (typeof t === "string") return t;
		const track = t.track || t.item || t.itemV2?.data || t;
		const name = track.name || track.title || track.metadata?.title || "";
		let artists = [];
		if (Array.isArray(track.artists)) {
			artists = track.artists.map((a) => (typeof a === "string" ? a : a.name || a.profile?.name || "")).filter(Boolean);
		} else if (Array.isArray(track.artists?.items)) {
			artists = track.artists.items.map((a) => a.profile?.name || a.name || "").filter(Boolean);
		} else if (track.metadata?.artist_name) {
			artists = [track.metadata.artist_name];
			let i = 1;
			while (track.metadata[`artist_name:${i}`]) {
				artists.push(track.metadata[`artist_name:${i}`]);
				i++;
			}
		}
		const artistStr = artists.slice(0, 2).join(", ");
		return artistStr && name ? `${artistStr} - ${name}` : (name || artistStr);
	}

	function getSpotifyToken() {
		return (
			Spicetify.Platform?.Session?.accessToken ||
			Spicetify.Platform?.AuthorizationAPI?.getState?.()?.token?.accessToken ||
			""
		);
	}

	async function webApi(url) {
		const fullUrl = url.startsWith("https://") ? url : "https://api.spotify.com/v1/" + url;
		let res = null;
		let lastError = null;

		// 1. Try Spicetify.CosmosAsync
		try {
			res = await Spicetify.CosmosAsync.get(fullUrl);
		} catch (e) {
			lastError = e;
		}

		// If CosmosAsync succeeded and returned valid data (not an error object)
		if (res && !res.error && !res.code && !res.message) {
			return res;
		}

		// 2. Fallback: direct fetch using user Bearer token
		const token = getSpotifyToken();
		if (token) {
			try {
				const r = await fetch(fullUrl, { headers: { Authorization: "Bearer " + token } });
				if (r.ok) return await r.json();
				const errJson = await r.json().catch(() => null);
				lastError = new Error((errJson?.error?.message) || `HTTP ${r.status}`);
			} catch (e) {
				lastError = e;
			}
		}

		if (res && res.error) throw new Error(res.error.message || `Spotify API error (${res.error.status || res.code})`);
		if (res && res.message) throw new Error(res.message);
		if (lastError) throw lastError;
		throw new Error("Cannot read data from Spotify API.");
	}

	function getUriType(u) {
		if (!u) return "";
		const s = String(u);
		if (s.includes(":playlist:") || s.startsWith("spotify:playlist:") || s.includes("/playlist/")) return "playlist";
		if (s.includes(":album:") || s.startsWith("spotify:album:") || s.includes("/album/")) return "album";
		if (s.includes(":track:") || s.startsWith("spotify:track:") || s.includes("/track/")) return "track";
		if (s.includes(":collection:") || s.startsWith("spotify:collection:") || s.includes("/collection/")) return "collection";
		if (s.includes(":artist:") || s.startsWith("spotify:artist:") || s.includes("/artist/")) return "artist";
		if (s.includes(":folder:") || s.startsWith("spotify:folder:")) return "folder";

		const parsed = Spicetify.URI?.from?.(u) || (typeof u === "string" ? Spicetify.URI?.fromString?.(u) : null);
		const t = String(parsed?.type || parsed?.Type || "").toLowerCase();
		if (t === "playlist_v2") return "playlist";
		return t;
	}

	function getEffectiveUris(uris, contextUri) {
		if (Array.isArray(uris) && uris.length > 0) return uris;
		if (typeof uris === "string" && uris) return [uris];
		if (contextUri) return [contextUri];

		// Fallback: check current page path if right-clicked on an empty area of the page
		const path = Spicetify.Platform?.History?.location?.pathname || "";
		if (path.startsWith("/playlist/")) {
			const id = path.split("/")[2];
			if (id) return [`spotify:playlist:${id}`];
		}
		if (path.startsWith("/album/")) {
			const id = path.split("/")[2];
			if (id) return [`spotify:album:${id}`];
		}
		if (path === "/collection/tracks") return ["spotify:collection:tracks"];
		return [];
	}

	// ---------- playlist resolver ----------
	async function resolvePlaylist(uri) {
		const id = playlistIdOf(uri);
		const rawUri = uri.startsWith("spotify:") ? uri : `spotify:playlist:${id}`;
		const tracks = [];

		// Method 1: GraphQL FetchPlaylistContents (returns names & artists directly in one shot)
		try {
			const queryDef = Spicetify.GraphQL?.Definitions?.FetchPlaylistContents ||
				Spicetify.GraphQL?.Definitions?.fetchPlaylistContents;
			if (queryDef && Spicetify.GraphQL?.Request) {
				for (let offset = 0; offset < MAX_TRACKS; offset += 100) {
					const gRes = await Spicetify.GraphQL.Request(queryDef, { uri: rawUri, offset, limit: 100 });
					const content = gRes?.data?.playlistV2?.content || gRes?.data?.playlist?.content;
					const items = content?.items;
					if (!Array.isArray(items) || !items.length) break;
					for (const it of items) {
						const q = query(it);
						if (q) tracks.push(q);
					}
					if (items.length < 100 || (content.totalCount && offset + 100 >= content.totalCount)) break;
				}
				if (tracks.length) return tracks.slice(0, MAX_TRACKS);
			}
		} catch (e) {
			console.warn("GraphQL playlist fetch failed:", e);
		}

		// Method 2: Spotify Web API playlists/{id}/tracks (paged, returns names & artists)
		try {
			let url = `playlists/${id}/tracks?limit=100&fields=next,items(track(name,type,artists(name)))`;
			while (url && tracks.length < MAX_TRACKS) {
				const res = await webApi(url);
				if (Array.isArray(res?.items) && res.items.length) {
					for (const it of res.items) {
						const q = query(it?.track);
						if (q) tracks.push(q);
					}
				}
				url = res?.next;
			}
			if (tracks.length) return tracks.slice(0, MAX_TRACKS);
		} catch (e) {
			console.warn("Web API playlist fetch failed:", e);
		}

		// Method 3: Spicetify.Platform.PlaylistAPI.getContents
		try {
			if (Spicetify.Platform?.PlaylistAPI?.getContents) {
				const pRes = await Spicetify.Platform.PlaylistAPI.getContents(rawUri, { limit: MAX_TRACKS });
				if (Array.isArray(pRes?.items) && pRes.items.length) {
					const missingUris = [];
					for (const it of pRes.items) {
						const t = it?.track || it;
						const q = query(t);
						if (q) tracks.push(q);
						else if (t?.uri) missingUris.push(t.uri);
					}
					if (tracks.length) return tracks;
					if (missingUris.length) {
						const sub = await resolveTrackUris(missingUris.slice(0, 50));
						if (sub.length) return sub;
					}
				}
			}
		} catch (e) {
			console.warn("Platform PlaylistAPI failed:", e);
		}

		// Method 4: CosmosAsync sp://core-playlist
		try {
			const cRes = await Spicetify.CosmosAsync.get(`sp://core-playlist/v1/playlist/${rawUri}/rows`);
			if (Array.isArray(cRes?.rows) && cRes.rows.length) {
				for (const r of cRes.rows) {
					const q = query(r);
					if (q) tracks.push(q);
				}
				if (tracks.length) return tracks;
			}
		} catch (_) {}

		return tracks;
	}

	// ---------- album resolver ----------
	async function resolveAlbum(uri) {
		const id = idOf(uri);
		const rawUri = uri.startsWith("spotify:") ? uri : `spotify:album:${id}`;
		const tracks = [];

		// Method 1: GraphQL queryAlbumTracks
		try {
			const queryDef = Spicetify.GraphQL?.Definitions?.queryAlbumTracks ||
				Spicetify.GraphQL?.Definitions?.getAlbum;
			if (queryDef && Spicetify.GraphQL?.Request) {
				const gRes = await Spicetify.GraphQL.Request(queryDef, {
					uri: rawUri,
					offset: 0,
					limit: 100,
				});
				const items = (gRes?.data?.albumUnion?.tracksV2 ?? gRes?.data?.albumUnion?.tracks ?? []).items;
				if (Array.isArray(items) && items.length) {
					for (const it of items) {
						const q = query(it);
						if (q) tracks.push(q);
					}
					if (tracks.length) return tracks;
				}
			}
		} catch (_) {}

		// Method 2: Web API albums/{id}/tracks
		try {
			for (let url = `albums/${id}/tracks?limit=50`; url && tracks.length < MAX_TRACKS; ) {
				const res = await webApi(url);
				if (Array.isArray(res?.items)) {
					for (const t of res.items) {
						const q = query(t);
						if (q) tracks.push(q);
					}
				}
				url = res?.next;
			}
		} catch (_) {}

		return tracks;
	}

	// ---------- liked songs resolver ----------
	async function resolveLikedTracks() {
		const tracks = [];
		try {
			for (let url = "me/tracks?limit=50"; url && tracks.length < MAX_TRACKS; ) {
				const res = await webApi(url);
				if (!Array.isArray(res?.items) || !res.items.length) break;
				for (const it of res.items) {
					const q = query(it?.track);
					if (q) tracks.push(q);
				}
				url = res.next;
			}
			if (tracks.length) return tracks.slice(0, MAX_TRACKS);
		} catch (_) {}

		try {
			if (Spicetify.Platform?.LibraryAPI?.getTracks) {
				const res = await Spicetify.Platform.LibraryAPI.getTracks({ limit: MAX_TRACKS });
				if (Array.isArray(res?.items)) {
					for (const it of res.items) {
						const q = query(it?.track || it);
						if (q) tracks.push(q);
					}
					if (tracks.length) return tracks;
				}
			}
		} catch (_) {}

		return tracks;
	}

	// ---------- artist resolver: the artist's top tracks ----------
	async function resolveArtist(uri) {
		const id = idOf(uri);
		const rawUri = String(uri).startsWith("spotify:") ? String(uri) : `spotify:artist:${id}`;
		const tracks = [];

		// Method 1: GraphQL queryArtistOverview (what the artist page itself shows)
		try {
			const queryDef = Spicetify.GraphQL?.Definitions?.queryArtistOverview;
			if (queryDef && Spicetify.GraphQL?.Request) {
				const gRes = await Spicetify.GraphQL.Request(queryDef, { uri: rawUri, locale: "", includePrerelease: false });
				const items = gRes?.data?.artistUnion?.discography?.topTracks?.items;
				if (Array.isArray(items)) {
					for (const it of items) {
						const q = query(it?.track || it);
						if (q) tracks.push(q);
					}
					if (tracks.length) return tracks;
				}
			}
		} catch (e) {
			console.warn("GraphQL artist fetch failed:", e);
		}

		// Method 2: Web API artists/{id}/top-tracks
		try {
			const res = await webApi(`artists/${id}/top-tracks?market=from_token`);
			for (const t of res?.tracks || []) {
				const q = query(t);
				if (q) tracks.push(q);
			}
		} catch (e) {
			console.warn("Web API artist top tracks failed:", e);
		}
		return tracks;
	}

	// Why the last lookup found nothing, shown in the error toast so failures can be diagnosed.
	const lookupErrors = [];
	const noteError = (where, e) => {
		const msg = `${where}: ${(e && (e.message || e.error?.message)) || e}`;
		console.warn("TS3AudioBot", msg);
		if (lookupErrors.length < 4 && !lookupErrors.includes(msg)) lookupErrors.push(msg);
	};

	// GraphQL track lookup: the same internal query the desktop client uses, no Web API involved.
	async function graphqlTrack(uri) {
		const def = Spicetify.GraphQL?.Definitions?.getTrack;
		if (!def || !Spicetify.GraphQL?.Request) return "";
		const res = await Spicetify.GraphQL.Request(def, { uri });
		const t = res?.data?.trackUnion;
		if (!t?.name) return "";
		const artists = [
			...(t.firstArtist?.items || []),
			...(t.otherArtists?.items || []),
			...(t.artistsWithRoles?.items || []).map((a) => a.artist || a),
		].map((a) => a?.profile?.name || a?.name).filter(Boolean);
		return query({ name: t.name, artists: [...new Set(artists)] });
	}

	// Track rows of the playlist / album the menu was opened in, keyed by track id.
	async function contextTracks(contextUri) {
		const map = new Map();
		const type = getUriType(contextUri);
		const add = (t) => { const id = idOf(t?.uri); const q = query(t); if (id && q && !map.has(id)) map.set(id, q); };
		if (type === "playlist" && Spicetify.Platform?.PlaylistAPI?.getContents) {
			const res = await Spicetify.Platform.PlaylistAPI.getContents(String(contextUri), { limit: MAX_TRACKS });
			for (const it of res?.items || []) add(it?.track || it);
		} else if (type === "album") {
			const def = Spicetify.GraphQL?.Definitions?.queryAlbumTracks || Spicetify.GraphQL?.Definitions?.getAlbum;
			if (def && Spicetify.GraphQL?.Request) {
				const res = await Spicetify.GraphQL.Request(def, { uri: String(contextUri), offset: 0, limit: 300 });
				const items = (res?.data?.albumUnion?.tracksV2 ?? res?.data?.albumUnion?.tracks ?? {}).items || [];
				for (const it of items) add(it?.track || it);
			}
		}
		return map;
	}

	// Last resort: read the selected rows of the visible track list.
	function selectedRowQueries() {
		const rows = [...document.querySelectorAll('[role="row"][aria-selected="true"]')];
		return rows.map((row) => {
			const title = row.querySelector(".main-trackList-rowTitle, [data-encore-id='text'][dir='auto']")?.textContent?.trim() || "";
			const artists = [...row.querySelectorAll('a[href*="/artist/"]')].map((a) => a.textContent.trim()).filter(Boolean);
			return query({ name: title, artists: [...new Set(artists)] });
		}).filter(Boolean);
	}

	// ---------- track batch resolver ----------
	// Tries several sources per track and keeps the input order; Spotify's public Web API is often
	// refused for the client's token, so it is not the first choice.
	async function resolveTrackUris(uris, contextUri = null) {
		const ids = uris.map(idOf).filter(Boolean);
		if (!ids.length) return [];
		const found = new Map();
		const missing = () => ids.filter((id) => !found.has(id));

		// 1. what is playing now
		const cur = Spicetify.Player.data?.item;
		if (cur && ids.includes(idOf(cur.uri))) { const q = query(cur); if (q) found.set(idOf(cur.uri), q); }

		// 2. GraphQL getTrack, a few at a time
		for (let i = 0; i < missing().length && Spicetify.GraphQL?.Definitions?.getTrack; ) {
			const batch = missing().slice(i, i + 8);
			const res = await Promise.all(batch.map((id) => graphqlTrack(`spotify:track:${id}`).catch((e) => { noteError("getTrack", e); return ""; })));
			batch.forEach((id, k) => { if (res[k]) found.set(id, res[k]); });
			i += batch.filter((id) => !found.has(id)).length; // skip the ones that failed
		}

		// 3. the playlist / album the menu was opened from
		if (missing().length && contextUri) {
			try {
				const ctx = await contextTracks(contextUri);
				for (const id of missing()) if (ctx.has(id)) found.set(id, ctx.get(id));
			} catch (e) { noteError("context", e); }
		}

		// 4. Web API, batches of 50
		for (let i = 0; i < missing().length; ) {
			const batch = missing().slice(i, i + 50);
			try {
				const res = await webApi("tracks?ids=" + batch.join(","));
				for (const t of res?.tracks || []) { const q = query(t); if (t?.id && q) found.set(t.id, q); }
			} catch (e) { noteError("Web API", e); break; }
			i += batch.filter((id) => !found.has(id)).length;
		}

		// 5. selected rows on screen, only when they line up with what is still missing
		if (missing().length === ids.length) {
			const rows = selectedRowQueries();
			if (rows.length === ids.length) return rows;
		}

		return ids.map((id) => found.get(id)).filter(Boolean);
	}

	// Resolves track / album / playlist / collection URIs to "artist - title" search strings, in order.
	async function resolveQueries(uris, contextUri = null) {
		const effective = getEffectiveUris(uris, contextUri);
		if (!effective.length) return [];
		lookupErrors.length = 0;

		const out = [];
		const trackUris = [];

		const flushTracks = async () => {
			if (!trackUris.length) return;
			const res = await resolveTrackUris(trackUris, contextUri);
			out.push(...res);
			trackUris.length = 0;
		};

		for (const uri of effective) {
			const type = getUriType(uri);
			if (type === "track") {
				trackUris.push(uri);
				continue;
			}
			await flushTracks();

			if (type === "playlist") {
				const pl = await resolvePlaylist(uri);
				out.push(...pl);
			} else if (type === "album") {
				const alb = await resolveAlbum(uri);
				out.push(...alb);
			} else if (type === "collection") {
				const liked = await resolveLikedTracks();
				out.push(...liked);
			} else if (type === "artist") {
				const top = await resolveArtist(uri);
				out.push(...top);
			}
		}

		await flushTracks();
		return out;
	}

	// ---------- sending ----------
	let running = null;

	const withSuffix = (q) => { const sfx = (cfg.searchSuffix || "").trim(); return sfx ? `${q} ${sfx}` : q; };

	async function sendQueries(queries, mode, job = null) {
		if (!job && running) { running.stop = true; notify("Stopping..."); return; }
		if (!cfg.uid || !cfg.token) { openSettings(); return; }
		if (!queries.length) { notify("No tracks found.", true); return; }
		const botId = cfg.botId;
		running = job || { stop: false };
		try {
			if (!bots.length) await loadBots().catch(() => {});
			const failed = [];
			let done = 0;
			for (const [i, q] of queries.entries()) {
				if (running.stop) break;
				const cmd = mode === "play" && i === 0 ? "play" : "add";
				notify(`${queries.length > 1 ? `${i + 1}/${queries.length} ` : ""}${cmd === "play" ? "Playing" : "Queueing"} on ${botName(botId)}: ${q}`);
				try {
					await api(onBot(botId, "search", "first", cmd, "youtube", withSuffix(q)));
				} catch (e) {
					// the suffix can leave a long query with no YouTube results at all; then try the plain query once
					const retry = withSuffix(q) !== q && !e.network && e.status !== 401;
					try {
						if (!retry) throw e;
						await api(onBot(botId, "search", "first", cmd, "youtube", q));
					} catch (e2) {
						failed.push(`${q}: ${e2.message}`);
					}
				}
				done++;
			}
			const ok = done - failed.length;
			notify(`${mode === "play" ? "Sent" : "Queued"} ${ok}/${queries.length} on ${botName(botId)}${running.stop ? " (stopped)" : ""}` +
				(failed.length ? `. Failed: ${failed.join(" | ")}` : ""), failed.length > 0);
		} catch (e) {
			notify(e.message, true);
		} finally {
			running = null;
		}
	}

	async function sendAll(uris, mode, contextUri = null) {
		if (running) { running.stop = true; notify("Stopping..."); return; }
		if (!cfg.uid || !cfg.token) { openSettings(); return; }
		// claimed before the slow lookup, so a second press stops this send instead of racing it
		const job = (running = { stop: false });
		try {
			notify("Fetching tracks from Spotify...");
			let queries;
			try {
				queries = await resolveQueries(uris, contextUri);
			} catch (e) {
				throw new Error("Could not read track info from Spotify: " + (e.message || e));
			}
			if (!queries.length) throw new Error("No tracks found in selection or playlist." + (lookupErrors.length ? " (" + lookupErrors.join("; ") + ")" : ""));
			if (job.stop) { notify("Stopped."); return; }
			await sendQueries(queries, mode, job);
		} catch (e) {
			notify(e.message, true);
		} finally {
			if (running === job) running = null;
		}
	}

	// ---------- settings dialog ----------
	function el(tag, props = {}, ...kids) {
		const e = document.createElement(tag);
		for (const [k, v] of Object.entries(props)) {
			if (k === "style") Object.assign(e.style, v);
			else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
			else e[k] = v;
		}
		e.append(...kids);
		return e;
	}

	function openSettings() {
		const field = { display: "block", width: "100%", boxSizing: "border-box", height: "34px", padding: "0 8px", margin: "4px 0 10px", borderRadius: "4px", border: "1px solid #555", background: "#222", color: "#fff" };
		const url = el("input", { type: "text", value: cfg.baseUrl, placeholder: "https://music.example.org", style: field });
		const uid = el("input", { type: "text", value: cfg.uid, placeholder: "TeamSpeak unique ID, ends with =", style: field });
		const token = el("input", { type: "password", value: cfg.token, placeholder: "from a private message: !api token", style: field });
		const bot = el("select", { style: field });
		const suffix = el("input", { type: "text", value: cfg.searchSuffix, placeholder: "empty = search for the plain title", style: field });
		const status = el("div", { style: { minHeight: "18px", fontSize: "13px", opacity: ".8" } });
		const fillBots = (list) => {
			bot.replaceChildren(...list.map((b) => el("option", { value: String(b.Id), textContent: `${b.Name} (#${b.Id})`, selected: b.Id === cfg.botId })));
			if (!list.length) bot.append(el("option", { value: String(cfg.botId), textContent: `bot ${cfg.botId}` }));
		};
		fillBots(bots);
		const typed = () => ({ baseUrl: url.value.trim(), uid: uid.value.trim(), token: token.value.trim() });
		const test = async () => {
			status.textContent = "Testing...";
			try {
				const list = await api("/bot/list", typed());
				fillBots(Array.isArray(list) ? list : []);
				status.textContent = `Connected, ${Array.isArray(list) ? list.length : 0} bot(s).`;
			}
			catch (e) { status.textContent = "Failed: " + e.message; }
		};
		const btn = { padding: "8px 16px", borderRadius: "500px", border: "0", cursor: "pointer", fontWeight: "700" };
		Spicetify.PopupModal.display({
			title: "TS3AudioBot Sender",
			content: el("div", {},
				el("label", { textContent: "Server URL" }), url,
				el("label", { textContent: "TeamSpeak UID" }), uid,
				el("label", { textContent: "API token" }), token,
				el("label", { textContent: "Bot" }), bot,
				el("label", { textContent: "Words added to every YouTube search" }), suffix,
				status,
				el("div", { style: { display: "flex", gap: "8px", justifyContent: "flex-end", marginTop: "12px" } },
					el("button", { textContent: "Test connection", style: { ...btn, background: "#333", color: "#fff" }, onclick: test }),
					el("button", { textContent: "Save", style: { ...btn, background: "#1ed760", color: "#000" }, onclick: () => {
						Object.assign(cfg, typed());
						cfg.botId = Number(bot.value) || 0;
						cfg.searchSuffix = suffix.value.trim();
						save();
						Spicetify.PopupModal.hide();
						bots = [];
						loadBots().catch(() => {}).then(() => notify(`Saved. Sending to ${botName(cfg.botId)}.`));
					} }))),
		});
		if (cfg.uid && cfg.token && !bots.length) test();
	}

	// ---------- menus ----------
	const isSupportedUri = (u) => {
		const type = getUriType(u);
		if (["track", "album", "playlist", "collection", "artist"].includes(type)) return true;
		if (type === "folder") return false; // playlist folders: nothing to resolve them with
		try {
			if (Spicetify.URI.isTrack(u) || Spicetify.URI.isAlbum(u) || Spicetify.URI.isPlaylistV1OrV2(u)) return true;
		} catch (_) {}
		return false;
	};

	const sendable = (uris, _, contextUri) => {
		const effective = getEffectiveUris(uris, contextUri);
		return effective.length > 0 && effective.every(isSupportedUri);
	};

	new Spicetify.ContextMenu.Item(
		"Play on TS bot",
		(uris, _, contextUri) => sendAll(uris, "play", contextUri),
		sendable,
		"play"
	).register();
	new Spicetify.ContextMenu.Item(
		"Queue on TS bot",
		(uris, _, contextUri) => sendAll(uris, "add", contextUri),
		sendable,
		"plus2px"
	).register();
	new Spicetify.ContextMenu.Item(
		"TS bot settings",
		openSettings,
		sendable,
		"edit"
	).register();

	// playbar button: queue what's playing now on Spotify
	function registerPlaybarButton() {
		if (!Spicetify.Playbar?.Button) {
			setTimeout(registerPlaybarButton, 300);
			return;
		}
		new Spicetify.Playbar.Button("Queue current song on TS bot", "plus2px", () => {
			const item = Spicetify.Player.data?.item;
			if (item) {
				const q = query(item);
				if (q) {
					sendQueries([q], "add");
					return;
				}
			}
			const uri = (item || Spicetify.Player.data?.track)?.uri;
			if (uri) sendAll([uri], "add");
			else notify("Nothing playing.", true);
		}, false, false, true);
	}
	registerPlaybarButton();

	if (!cfg.uid || !cfg.token) notify("Right-click a track > TS bot settings to connect.");
	else loadBots().catch(() => {});
})();
