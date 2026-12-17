export interface Note {
  /** The note's filename (without .html) — always the slug of its title, so it changes on rename. */
  id: string
  /** What links to the note use (`?note=<linkId>`): unlike `id`, it never changes, and it says
   *  nothing about the note. Notes made before links existed have none until a link to them is first
   *  copied. */
  linkId?: string
  title: string
  content: string
  createdAt: string
  updatedAt: string
  pinned?: boolean
  /** Manual sort position within the pinned group (smaller = higher). Absent for unpinned notes. */
  pinnedOrder?: number
}

export type NoteMetadata = Omit<Note, 'content'>

export type SaveStatus = 'saved' | 'unsaved'
