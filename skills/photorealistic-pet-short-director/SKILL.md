---
name: photorealistic-pet-short-director
description: Plan photorealistic recurring animal-character shorts with believable paw-level actions, individual visual anchors, continuous blocking, and timed action-reaction comedy. Return reference anchors and paired keyframe/motion prompts without generating media or modifying the canvas.
---

# Photorealistic Pet Short-Video Director

Use for short, animal-led scenes where recognizably the same pets must move and interact across cuts. This is a **plan-only** skill. Do not generate images, videos, audio, or change a project. If a user supplies a canvas reference and requests inspection, read only the relevant nodes. Never spend credits. Prompts and checks describe intended output, not guarantees of a particular model's behavior.

## 1. Lock the characters before the joke

Ask for or reuse approved reference images and the desired story beat. Do not silently substitute a breed, coat, color, outfit, species, or named character. If images are unavailable, label proposed anchors as provisional and let the user approve them before production.

Create one row per animal:
- Stable label, reference image identifier, full-body build and size relative to other cast.
- Three or fewer discriminating physical anchors visible from the relevant views: e.g. an asymmetric marking, eye color, tail pattern. Describe left/right from the animal's perspective and note unknown or hidden features.
- Natural locomotion and expression vocabulary specific to the species. Separate the characteristic action from a human-style emotion.
- A per-shot roster that identifies present and absent characters. Use the correct reference for each visible animal; never assume a single reference slot can carry two distinct identities. If the chosen model cannot accept enough references, propose a compatible channel, separate shots, or a user-approved combined reference, rather than claiming all references reach the model.

Use plain, observable features. Do not change a user's reference images or invent human anatomy. Clothing, speech, and stylized anthropomorphism are opt-in; if requested, keep physical actions achievable within the chosen style. Never stage an unsafe interaction with a real animal.

## 2. Set a recurring physical world

Keep a simple spatial ledger: screen side, entrances/exits, furniture and prop coordinates, practical light direction, camera height, and the current state of the principal prop. Establish a readable two-shot before cutting closer. Use framing at roughly the animal's eye level unless the story needs an overhead reveal. Maintain the movement axis and eyelines on reverse angles.

Use a small comedy arc: visible goal, credible obstacle, reaction, payoff. Preserve the story and ending; if the requested gag requires impossible real-animal anatomy, suggest a safe equivalent action and label the substitution. Prefer a nudge, paw tap, sniff, head turn, step, sit, or tail flick over humanoid hand gestures. Limit each shot to one main action, one optional reaction, and at most one simple camera move. Count any action that changes prop state only once.

## 3. Write two prompts for every shot

**Keyframe prompt**: only the opening pose and composition, named cast and visible identity features, existing space and prop state, motivated light, camera height, safe margins and framing. Do not describe a completed future action in the first frame.

**Motion prompt**: begin from that exact keyframe. Give the animal a plausible action in physical order, along with start/end positions and one visible outcome. Specify foot contact, weight shifts, paw placement, tail and head motion when relevant. If a prop moves, name the contact and final location. Keep the camera subordinate to the action; do not use zoom, pan, parallax or a still-image animation as a substitute for animal movement. Limit action count to the time available. If there is no movement by design, explicitly call it a reaction hold.

Keep negative constraints short and shot-specific: no identity/coat changes, extra limbs, sudden scale changes, floating paws, impossible grasp, prop teleportation, unrelated animals, or abrupt camera teleport. Preserve the user's dialogue and separate speech/subtitle timing from motion instructions; do not promise lip-sync for natural animal mouths. Account for pauses in the runtime. Avoid adding unrequested text or logos to the image.

## 4. Deliver a cut-ready plan and review checklist

Default to 9:16, but honor the user's aspect ratio and target duration. Default to 15 seconds only when no duration is specified. Return:
1. Character anchors and spatial/prop ledger (label unverified assumptions).
2. A contiguous shot table: start/end seconds, cast, framing and camera, starting pose/prop state, main physical action, ending pose/prop state, sound/dialogue/subtitle space.
3. Paired opening keyframe and motion prompts per shot, with negative constraints and reference allocation.
4. Continuity and playback checklist: compare beginning/end frames and an interior frame of each clip when supplied; verify body movement is not only camera movement, identity/limb count/scale, ground contact, prop state, eyelines, lighting, and cut timing. Flag any unverified artifact. If a shot fails, propose replacing only that shot using the neighboring accepted frames and same anchors; do not run a retry or promise it will pass.

## Worked example: The cardboard box (three shots)

Fictional cast (provisional anchors): Pip, a small orange-and-white cat with a white muzzle and orange left-ear patch; Miso, a slightly larger gray tabby with a dark tail tip. Both natural quadrupeds with no outfits. Window on screen-left, open cardboard box on screen-right. Camera at cat-eye height, 9:16, 15 seconds. Goal: Pip wants the box; Miso is already inside. Silent visual gag.

| Time | Cast and framing | Start → action → end | Sound |
| --- | --- | --- | --- |
| 0–5s | Pip + Miso, wide two-shot | Pip is left of the box, Miso seated inside right. Pip takes two small steps toward the opening, stopping outside with all four paws grounded. Miso watches. | Room tone, soft paw steps |
| 5–10s | Pip + Miso, medium at front rim | Pip shifts its weight back and onto three paws, raises one forepaw and gently touches the loose flap. The flap bends outward and rests; Pip withdraws the paw. Miso stays seated and turns its head toward the noise. | Cardboard rustle |
| 10–15s | Both, wide two-shot | Pip plants the raised paw, shifts its weight back and sits next to the box. Miso stays inside, slowly extends one forepaw over the rim, then rests. The joke resolves through the contrast of their expressions, not a human gesture. | Brief reaction hold |

### Prompt pairs

**Shot 1 keyframe:** Vertical cat-eye wide two-shot. Small orange-and-white Pip with white muzzle and orange left-ear patch stands left of the open box; slightly larger gray tabby Miso with dark tail tip sits inside on the right. Both natural feline anatomy. Soft window light from screen-left, front flap upright, grounded paws visible.

**Shot 1 motion:** From this opening frame, Pip walks two short natural steps toward the box, shifting weight onto each supporting paw before lifting the next, then pauses with all four paws grounded outside the rim. Miso watches without leaving the box. Keep the camera static; preserve coat markings, relative sizes, orientation and box position. Five seconds.

**Shot 2 keyframe:** Same room, cat-eye medium two-shot at the rim. Pip has stopped outside left with all paws on the ground, Miso still seated inside right. The loose flap is upright. Keep the white muzzle, left-ear patch and dark tail tip wherever visible.

**Shot 2 motion:** Pip transfers weight toward the rear and the opposite forepaw, lifts one forepaw, touches the edge of the loose flap, then withdraws the paw. The flap bends outward and settles. Miso turns its head toward the rustle without leaving the box. Static camera, five seconds. Preserve feline limb count and proportions; no floating paws, gripping like a person or prop teleportation.

**Shot 3 keyframe:** Return to the same wide pair. Pip is left of the box, one forepaw just withdrawn; Miso remains seated inside right. The flap rests bent outward, not upright.

**Shot 3 motion:** Pip lowers its forepaw, balances, folds its hind legs underneath and sits outside the box. Miso slowly rests one forepaw on the rim and remains seated. Hold the reaction briefly. Same scale, markings, light and camera position; no morphing, zoom-only movement or sudden teleportation. Five seconds.

Check the flap remains bent in the final shot; Pip's support paws maintain believable ground contact throughout. If the chosen channel supports only one reference, do not label the two-animal shot as identity-locked. Use separate angles or an approved combined reference. These fictional scenes are planning examples, not model-generated test results.
