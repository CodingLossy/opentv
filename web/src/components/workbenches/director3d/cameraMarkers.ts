import type { Group, Object3D } from 'three';
import type { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import type { Stage3DCameraPin } from '../../../../../shared/types.ts';
import { disposeObject3D } from '../../../utils/viewport3d.ts';
import { createCameraMarkerMesh } from './sceneBuilder.ts';

export function cancelCameraDrag(transform: TransformControls | undefined): void {
  if (!transform?.dragging || transform.object?.userData.entityKind !== 'camera') return;
  const marker = transform.object;
  // The dragging-changed listener commits the attached object's pose on release.
  transform.detach();
  transform.pointerUp(null);
  transform.attach(marker);
}

export function syncCameraMarkers(
  group: Group,
  transform: TransformControls,
  cameras: Stage3DCameraPin[],
  activeId?: string,
  selectedId?: string,
): void {
  // Imported stages can have multiple markers with the same or missing ID.
  const byId = new Map<string, Object3D[]>();
  for (const marker of group.children) {
    const id = marker.userData.entityId;
    const matches = byId.get(id);
    if (matches) matches.push(marker);
    else byId.set(id, [marker]);
  }

  function remove(marker: Object3D) {
    if (transform.object === marker) {
      transform.detach();
      if (transform.dragging) transform.pointerUp(null);
    }
    group.remove(marker);
    disposeObject3D(marker);
  }

  for (const pin of cameras) {
    const marker = byId.get(pin.id)?.shift();
    const active = pin.id === activeId;
    const selected = pin.id === selectedId;
    const appearance = [active, selected, pin.fov, pin.focalLengthMm, pin.aspectRatio].join('|');
    const dragging = transform.dragging && transform.object === marker;
    if (marker && (dragging || marker.userData.appearance === appearance)) {
      if (!dragging) {
        marker.position.set(...pin.position);
        marker.scale.setScalar(1);
      }
      // Aim from the live position since release may not trigger another sync.
      if (!dragging || transform.mode === 'translate') marker.lookAt(...pin.target);
    } else {
      if (marker) remove(marker);
      const next = createCameraMarkerMesh(pin, active, selected);
      next.userData.appearance = appearance;
      group.add(next);
    }
  }
  for (const unused of byId.values()) unused.forEach(remove);
}
