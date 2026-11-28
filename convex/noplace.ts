/** Fly.io's answer (429) to a new Sprite when 10 of the organization run, or when it made 10 in the last minute, as
 *  byoa's Sprites adapter reports it. Only a new Sprite gets it; one that wakes does not (checked 2026-11-28). */
export const noPlace = (message: string) => /POST \/v1\/sprites: 429\b/.test(message)
