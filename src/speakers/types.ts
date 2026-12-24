// What μTube asks of a make of speaker. Each make has a driver; only Sonos has one so far (sonos.ts).

/** One room: a speaker, or several set up as one (a stereo pair, a home cinema set). */
export interface Room {
    /** The speaker's own ID, which stays the same when it's renamed or its address changes. */
    uid:     string;
    name:    string;
    address: string;
    /** The `uid` of the room that leads its group: its own when it plays alone. */
    leader:  string;
}

/** What a speaker is doing, by its own account: it may say it's playing while it makes no sound. */
export interface SpeakerState {
    state:    'playing' | 'paused' | 'stopped' | 'starting';
    /** The link it's playing, or whatever else it has as its source. */
    source:   string;
    /** Seconds into the link. */
    position: number;
    /** 0 to 100. */
    volume:   number;
    muted:    boolean;
}

/** Something to play: a link that the speaker fetches itself, and its type. */
export interface Playable {
    url:  string;
    mime: string;
}

/**
 * A make of speakers. Addresses are the speakers' own; a command for a group goes to its leader.
 *
 * There's no "jump to": a speaker may hang when told to jump within a stream, so μTube gives it a new link that starts
 * at the chosen place instead.
 */
export interface SpeakerDriver {
    /** Looks for speakers on the network: the addresses of those that answered. Not every network lets it. */
    discover(): Promise<string[]>;

    /** Every room that the speaker at an address knows of, itself included. */
    rooms(address: string): Promise<Room[]>;

    /** The model, for telling speakers with the same name apart. */
    model(address: string): Promise<string>;

    /** What a speaker is doing. */
    state(address: string): Promise<SpeakerState>;

    /** Plays a link, in place of whatever was there. */
    play(address: string, what: Playable): Promise<void>;

    /** Pauses. */
    pause(address: string): Promise<void>;

    /** Carries on after a pause. */
    resume(address: string): Promise<void>;

    /** Stops. */
    stop(address: string): Promise<void>;

    /** Sets the volume of one speaker (0 to 100). */
    setVolume(address: string, volume: number): Promise<void>;

    /** Mutes one speaker, or lets it sound again. */
    setMuted(address: string, muted: boolean): Promise<void>;

    /** Has a speaker play what another is playing, in time with it. */
    join(address: string, leader: Room): Promise<void>;

    /** Takes a speaker out of its group. */
    leave(address: string): Promise<void>;

    /** Stops a speaker and gives it back its own queue. Its group stays as it is. */
    release(room: Room): Promise<void>;

    /** Remembers a speaker's source and volume; the function it gives puts them back. */
    remember(address: string): Promise<() => Promise<void>>;
}

/** A speaker that didn't do as asked. */
export class SpeakerError extends Error {
    /**
     * Creates the error.
     *
     * @param {'unreachable' | 'refused'} reason  Whether it didn't answer, or answered with an error
     * @param {string}                    message What happened, for the log
     */
    constructor(
        readonly reason: 'unreachable' | 'refused',
        message: string,
    ) {
        super(message);
    }
}
