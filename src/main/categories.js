'use strict';

/**
 * Assign each clip to the first category whose keywords appear in its name
 * (case-insensitive). Clips that match nothing go to "Other" (index -1).
 *
 * @template {{ name: string }} T
 * @param {T[]} clips
 * @param {{ keywords: string[] }[]} categories
 * @returns {(T & { category: number })[]}
 */
function categoriseClips(clips, categories) {
  const lists = (categories || []).map((c) => (c.keywords || []).map((k) => String(k).toUpperCase()).filter(Boolean));
  return clips.map((clip) => {
    const upper = String(clip.name).toUpperCase();
    const category = lists.findIndex((keywords) => keywords.some((k) => upper.includes(k)));
    return { ...clip, category };
  });
}

module.exports = { categoriseClips };
