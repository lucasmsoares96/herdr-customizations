import type { Register } from 'claude-code'

// By default, a plain Enter typed while a turn is running interrupts that
// turn right away. Claude Code already has a "wait its turn" mode for a
// mid-turn prompt (what `ctrl+x enter` sets: `wait: true`) that queues the
// message and delivers it only once the current turn ends. This mod makes
// that the default for every mid-turn prompt, so a plain Enter never cuts
// off a running turn.
export const register: Register = on => {
  on('prompt.submit', ($, e, next) => {
    // Only mid-turn prompts have a turnId. Leave alone: the user's own
    // explicit wait (already true), programmatic submissions (a plugin's,
    // never user-typed), and anything meta (not shown to the user as typed).
    if (!e.turnId || e.wait || e.isMeta) {
      return next(e)
    }

    $.ui.toast('Message queued — will be delivered once the current turn finishes')

    return next({ ...e, wait: true })
  })
}
