// Sonos speakers, controlled over the local network (UPnP: SOAP requests to port 1400). Sonos doesn't support this
// for other apps and lets owners switch it off ("UPnP" in the Sonos app's security settings): it has to stay on.
//
// What was learned from real speakers:
// - A link is refused (error 714) unless the details sent with it name its type.
// - A speaker told to jump within a stream of unknown length hangs for a minute or more, so there's no jumping here.
// - A speaker's word that it's playing means little: one in a group said so in silence.
import dgram from 'node:dgram';
import os    from 'node:os';

import { SpeakerError, type Playable, type Room, type SpeakerDriver, type SpeakerState } from './types.ts';

const PORT        = 1400;
const TIMEOUT_MS  = 8000;
const DISCOVER_MS = 2500;
const SSDP        = { address: '239.255.255.250', port: 1900 };
const SEARCH =
    'M-SEARCH * HTTP/1.1\r\n' +
    `HOST: ${SSDP.address}:${SSDP.port}\r\n` +
    'MAN: "ssdp:discover"\r\n' +
    'MX: 1\r\n' +
    'ST: urn:schemas-upnp-org:device:ZonePlayer:1\r\n\r\n';

const SERVICES = {
    AVTransport:       '/MediaRenderer/AVTransport/Control',
    RenderingControl:  '/MediaRenderer/RenderingControl/Control',
    ZoneGroupTopology: '/ZoneGroupTopology/Control',
} as const;

const STATES: Record<string, SpeakerState['state']> = {
    PLAYING:         'playing',
    PAUSED_PLAYBACK: 'paused',
    TRANSITIONING:   'starting',
};

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/**
 * Escapes text for XML.
 *
 * @param {string} s The text
 *
 * @return {string}
 */
const escapeXml = (s: string): string =>
    s
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&apos;');

/**
 * Text from XML, its entities turned back into characters.
 *
 * @param {string} s The XML text
 *
 * @return {string}
 */
const unescapeXml = (s: string): string =>
    s.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(\w+));/gi, (all, dec, hex, name) => {
        const code = dec ? Number(dec) : hex ? Number.parseInt(hex, 16) : 0;

        return code && code <= 0x10ffff ? String.fromCodePoint(code) : (ENTITIES[name] ?? all);
    });

/**
 * The attributes of an XML tag.
 *
 * @param {string} tag The tag's text
 *
 * @return {Record<string, string>}
 */
const attributes = (tag: string): Record<string, string> =>
    Object.fromEntries([...tag.matchAll(/([\w:]+)="([^"]*)"/g)].map((m) => [m[1]!, unescapeXml(m[2]!)]));

/**
 * A time such as 1:02:03 in seconds (0 when it isn't one: a speaker says NOT_IMPLEMENTED when it doesn't know).
 *
 * @param {string | undefined} time The time
 *
 * @return {number}
 */
function seconds(time: string | undefined): number {
    const m = /^(\d+):(\d\d):(\d\d)/.exec(time ?? '');

    return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
}

/**
 * Seconds as a speaker writes them (h:mm:ss).
 *
 * @param {number} secs The seconds
 *
 * @return {string}
 */
const clock = (secs: number): string =>
    [secs / 3600, (secs / 60) % 60, secs % 60].map((n) => String(Math.floor(n)).padStart(2, '0')).join(':');

/**
 * The details that go with a link: without its type, the speaker refuses it.
 *
 * @param {Playable} what The link
 *
 * @return {string}
 */
const details = ({ url, mime }: Playable): string =>
    '<DIDL-Lite xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" ' +
    'xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/"><item id="1" parentID="0" restricted="1">' +
    '<upnp:class>object.item.audioItem.musicTrack</upnp:class>' +
    `<res protocolInfo="http-get:*:${escapeXml(mime)}:*">${escapeXml(url)}</res></item></DIDL-Lite>`;

/**
 * The rooms in a speaker's list of groups. Leaves out what isn't a room of its own: the second speaker of a stereo
 * pair, a home cinema's surrounds, and Sonos's network bridges.
 *
 * @param {string} xml The list (ZoneGroupState)
 *
 * @return {Room[]}
 */
export function parseRooms(xml: string): Room[] {
    const rooms: Room[] = [];

    for (const group of xml.matchAll(/<ZoneGroup\s([^>]*)>([\s\S]*?)<\/ZoneGroup>/g)) {
        const leader = attributes(group[1]!).Coordinator ?? '';

        for (const member of group[2]!.matchAll(/<ZoneGroupMember\s([^>]*)>/g)) {
            const a       = attributes(member[1]!);
            const address = /^http:\/\/(\d+\.\d+\.\d+\.\d+):/.exec(a.Location ?? '')?.[1];

            if (a.UUID && address && a.Invisible !== '1' && a.IsZoneBridge !== '1') {
                rooms.push({ uid: a.UUID, name: a.ZoneName ?? '', address, leader });
            }
        }
    }

    return rooms;
}

/** The driver for Sonos speakers. */
export class Sonos implements SpeakerDriver {
    /**
     * Creates the driver.
     *
     * @param {(url: string, init?: RequestInit) => Promise<Response>} [request=fetch] Makes the requests (tests give
     *                                                                                 their own)
     */
    constructor(private readonly request: (url: string, init?: RequestInit) => Promise<Response> = fetch) {}

    /**
     * Looks for speakers by multicast (SSDP), from each of this machine's networks. Finds nothing where multicast
     * doesn't reach: in Docker's own networks, say.
     *
     * @return {Promise<string[]>}
     */
    async discover(): Promise<string[]> {
        const own = Object.values(os.networkInterfaces())
            .flat()
            .filter((a) => a && a.family === 'IPv4' && !a.internal)
            .map((a) => a!.address);
        const found = new Set<string>();
        const sockets = own.map((address) => {
            const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

            socket.on('error', () => {}); // a network that can't do it
            socket.on('message', (data, from) => {
                if (/ZonePlayer|Sonos/i.test(data.toString())) {
                    found.add(from.address);
                }
            });
            socket.bind(0, address, () => {
                try {
                    socket.setMulticastInterface(address);
                    socket.send(SEARCH, SSDP.port, SSDP.address);
                    // Asked twice: these messages get lost.
                    setTimeout(() => socket.send(SEARCH, SSDP.port, SSDP.address), DISCOVER_MS / 4).unref();
                } catch {}
            });

            return socket;
        });

        await Bun.sleep(DISCOVER_MS);
        sockets.forEach((s) => {
            try {
                s.close();
            } catch {}
        });

        return [...found];
    }

    /**
     * Every room of the household that a speaker belongs to.
     *
     * @param {string} address A speaker's address
     *
     * @return {Promise<Room[]>}
     *
     * @throws {SpeakerError} When it doesn't answer as a Sonos speaker does
     */
    async rooms(address: string): Promise<Room[]> {
        const answer = await this.ask(address, 'ZoneGroupTopology', 'GetZoneGroupState');
        const rooms  = parseRooms(answer.ZoneGroupState ?? '');

        if (!rooms.length) {
            throw new SpeakerError('unreachable', `${address} listed no speakers`);
        }

        return rooms;
    }

    /**
     * A speaker's model, such as "Sonos Era 100".
     *
     * @param {string} address The speaker's address
     *
     * @return {Promise<string>}
     *
     * @throws {SpeakerError} When it doesn't answer
     */
    async model(address: string): Promise<string> {
        const { ok, text } = await this.send(address, '/xml/device_description.xml');

        return ok ? unescapeXml(/<modelName>([^<]*)</.exec(text)?.[1] ?? '') : '';
    }

    /**
     * What a speaker says it's doing.
     *
     * @param {string} address The speaker's address
     *
     * @return {Promise<SpeakerState>}
     *
     * @throws {SpeakerError} When it doesn't answer
     */
    async state(address: string): Promise<SpeakerState> {
        const [transport, media, at, volume, mute] = await Promise.all([
            this.ask(address, 'AVTransport', 'GetTransportInfo'),
            this.ask(address, 'AVTransport', 'GetMediaInfo'),
            this.ask(address, 'AVTransport', 'GetPositionInfo'),
            this.ask(address, 'RenderingControl', 'GetVolume', { Channel: 'Master' }),
            this.ask(address, 'RenderingControl', 'GetMute', { Channel: 'Master' }),
        ]);

        return {
            state:    STATES[transport.CurrentTransportState ?? ''] ?? 'stopped',
            source:   media.CurrentURI ?? '',
            position: seconds(at.RelTime),
            volume:   Number(volume.CurrentVolume) || 0,
            muted:    mute.CurrentMute === '1',
        };
    }

    /**
     * Plays a link.
     *
     * @param {string}   address The speaker's address
     * @param {Playable} what    The link
     *
     * @return {Promise<void>}
     *
     * @throws {SpeakerError} When the speaker doesn't answer or refuses, as it may when it can't reach the link
     */
    async play(address: string, what: Playable): Promise<void> {
        await this.setSource(address, what.url, details(what));
        await this.resume(address);
    }

    /**
     * Pauses.
     *
     * @param {string} address The speaker's address
     *
     * @return {Promise<void>}
     */
    async pause(address: string): Promise<void> {
        await this.call(address, 'AVTransport', 'Pause');
    }

    /**
     * Carries on after a pause.
     *
     * @param {string} address The speaker's address
     *
     * @return {Promise<void>}
     */
    async resume(address: string): Promise<void> {
        await this.call(address, 'AVTransport', 'Play', { Speed: '1' });
    }

    /**
     * Stops.
     *
     * @param {string} address The speaker's address
     *
     * @return {Promise<void>}
     */
    async stop(address: string): Promise<void> {
        await this.call(address, 'AVTransport', 'Stop');
    }

    /**
     * Sets one speaker's volume.
     *
     * @param {string} address The speaker's address
     * @param {number} volume  0 to 100
     *
     * @return {Promise<void>}
     */
    async setVolume(address: string, volume: number): Promise<void> {
        const level = String(Math.round(Math.min(100, Math.max(0, volume))));

        await this.call(address, 'RenderingControl', 'SetVolume', { Channel: 'Master', DesiredVolume: level });
    }

    /**
     * Mutes one speaker, or lets it sound again.
     *
     * @param {string}  address The speaker's address
     * @param {boolean} muted   Whether to mute it
     *
     * @return {Promise<void>}
     */
    async setMuted(address: string, muted: boolean): Promise<void> {
        await this.call(address, 'RenderingControl', 'SetMute', { Channel: 'Master', DesiredMute: muted ? '1' : '0' });
    }

    /**
     * Has a speaker follow another, in time with it.
     *
     * @param {string} address The speaker's address
     * @param {Room}   leader  The room to follow
     *
     * @return {Promise<void>}
     */
    async join(address: string, leader: Room): Promise<void> {
        await this.setSource(address, `x-rincon:${leader.uid}`);
    }

    /**
     * Takes a speaker out of its group.
     *
     * @param {string} address The speaker's address
     *
     * @return {Promise<void>}
     */
    async leave(address: string): Promise<void> {
        await this.call(address, 'AVTransport', 'BecomeCoordinatorOfStandaloneGroup');
    }

    /**
     * Stops a speaker and gives it back its own queue, so that nothing of μTube's is left for its buttons to start.
     *
     * @param {Room} room The speaker's room
     *
     * @return {Promise<void>}
     */
    async release({ address, uid }: Room): Promise<void> {
        await this.stop(address).catch((err) => {
            // Stopping what has already stopped is refused.
            if (!(err instanceof SpeakerError) || err.reason !== 'refused') {
                throw err;
            }
        });
        await this.setSource(address, `x-rincon-queue:${uid}#0`);
    }

    /**
     * Remembers a speaker's source, its place in it, and its volume. Some sources can't be given back (another app's
     * session): the speaker is then left on its own queue, as the Sonos app leaves it.
     *
     * @param {string} address The speaker's address
     *
     * @return {Promise<() => Promise<void>>}
     *
     * @throws {SpeakerError} When it doesn't answer
     */
    async remember(address: string): Promise<() => Promise<void>> {
        const [before, media, at, rooms] = await Promise.all([
            this.state(address),
            this.ask(address, 'AVTransport', 'GetMediaInfo'),
            this.ask(address, 'AVTransport', 'GetPositionInfo'),
            this.rooms(address),
        ]);
        const uid   = rooms.find((r) => r.address === address)?.uid;
        const queue = `x-rincon-queue:${uid}#0`;

        return async () => {
            // The volume whatever happens: a speaker left loud is worse than one left on the wrong source.
            const volume = Promise.allSettled([
                this.setVolume(address, before.volume),
                this.setMuted(address, before.muted),
            ]);

            try {
                await this.setSource(address, before.source || queue, media.CurrentURIMetaData ?? '');

                if (before.source.startsWith('x-rincon-queue:') && Number(at.Track) > 0) {
                    await this.seek(address, 'TRACK_NR', at.Track!);
                    await this.seek(address, 'REL_TIME', clock(before.position));
                }
            } catch {
                await this.setSource(address, queue);
            }

            const failed = (await volume).find((r) => r.status === 'rejected');

            if (failed) {
                throw failed.reason;
            }
        };
    }

    // -------------------------------------------------------------------------------------------

    /**
     * Gives a speaker something to play, without starting it.
     *
     * @param {string} address       The speaker's address
     * @param {string} source        A link, or one of Sonos's own (a queue, another speaker)
     * @param {string} [metadata=''] The details that go with it
     *
     * @return {Promise<void>}
     */
    private async setSource(address: string, source: string, metadata: string = ''): Promise<void> {
        await this.call(address, 'AVTransport', 'SetAVTransportURI', {
            CurrentURI:         source,
            CurrentURIMetaData: metadata,
        });
    }

    /**
     * Moves within the speaker's own queue. Never within a link of μTube's: see the top of this file.
     *
     * @param {string} address The speaker's address
     * @param {string} unit    What the target counts: TRACK_NR or REL_TIME
     * @param {string} target  The target
     *
     * @return {Promise<void>}
     */
    private async seek(address: string, unit: 'TRACK_NR' | 'REL_TIME', target: string): Promise<void> {
        await this.call(address, 'AVTransport', 'Seek', { Unit: unit, Target: target });
    }

    /**
     * A question to a speaker: asked again if there's no answer, as nothing changes by asking.
     *
     * @param {string}                 address   The speaker's address
     * @param {keyof typeof SERVICES}  service   The UPnP service
     * @param {string}                 action    The action
     * @param {Record<string, string>} [args={}] Its arguments
     *
     * @return {Promise<Record<string, string>>}
     */
    private async ask(
        address: string,
        service: keyof typeof SERVICES,
        action: string,
        args: Record<string, string> = {},
    ): Promise<Record<string, string>> {
        try {
            return await this.call(address, service, action, args, TIMEOUT_MS / 2);
        } catch (err) {
            if (err instanceof SpeakerError && err.reason === 'refused') {
                throw err;
            }

            return this.call(address, service, action, args, TIMEOUT_MS / 2);
        }
    }

    /**
     * One action of a UPnP service.
     *
     * @param {string}                 address                The speaker's address
     * @param {keyof typeof SERVICES}  service                The UPnP service
     * @param {string}                 action                 The action
     * @param {Record<string, string>} [args={}]              Its arguments
     * @param {number}                 [timeoutMs=TIMEOUT_MS] How long to wait for the answer
     *
     * @return {Promise<Record<string, string>>} The values it answers with
     *
     * @throws {SpeakerError} When it doesn't answer or refuses
     */
    private async call(
        address: string,
        service: keyof typeof SERVICES,
        action: string,
        args: Record<string, string> = {},
        timeoutMs: number = TIMEOUT_MS,
    ): Promise<Record<string, string>> {
        const type = `urn:schemas-upnp-org:service:${service}:1`;
        const values = Object.entries({ ...(service === 'ZoneGroupTopology' ? {} : { InstanceID: '0' }), ...args })
            .map(([k, v]) => `<${k}>${escapeXml(v)}</${k}>`)
            .join('');
        const { ok, status, text } = await this.send(address, SERVICES[service], timeoutMs, {
            method:  'POST',
            headers: { 'content-type': 'text/xml; charset="utf-8"', soapaction: `"${type}#${action}"` },
            body:
                '<?xml version="1.0" encoding="utf-8"?>' +
                '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" ' +
                's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>' +
                `<u:${action} xmlns:u="${type}">${values}</u:${action}></s:Body></s:Envelope>`,
        });

        if (!ok) {
            const code = /<errorCode>(\d+)/.exec(text)?.[1] ?? `HTTP ${status}`;

            throw new SpeakerError('refused', `${address} refused ${action} (${code})`);
        }

        return Object.fromEntries(
            [...text.matchAll(/<(\w+)>([^<]*)<\/\1>/g)].map((m) => [m[1]!, unescapeXml(m[2]!)]),
        );
    }

    /**
     * A request to a speaker, read to the end.
     *
     * @param {string}      address                The speaker's address
     * @param {string}      path                   The path
     * @param {number}      [timeoutMs=TIMEOUT_MS] How long to wait for the whole answer
     * @param {RequestInit} [init={}]              The request
     *
     * @return {Promise<{ ok: boolean; status: number; text: string }>}
     *
     * @throws {SpeakerError} When there's no answer in time
     */
    private async send(
        address: string,
        path: string,
        timeoutMs: number = TIMEOUT_MS,
        init: RequestInit = {},
    ): Promise<{ ok: boolean; status: number; text: string }> {
        try {
            const res = await this.request(`http://${address}:${PORT}${path}`, {
                ...init,
                redirect: 'error',
                signal:   AbortSignal.timeout(timeoutMs),
            });

            return { ok: res.ok, status: res.status, text: await res.text() };
        } catch (err) {
            const why = err instanceof Error ? err.message : err;

            throw new SpeakerError('unreachable', `${address} didn't answer: ${why}`);
        }
    }
}
