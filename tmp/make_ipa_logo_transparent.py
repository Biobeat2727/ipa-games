from __future__ import annotations

from collections import Counter, deque
from pathlib import Path

import numpy as np
from PIL import Image


SOURCE = Path(r"C:\Users\davey\Downloads\IPA logo.png")
OUTPUT = Path(r"C:\Users\davey\ipa_game\output\imagegen\ipa-logo-transparent.png")


def fit_over_white(rgb: np.ndarray, foreground: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Fit opaque foreground composited over white; return opacity and RMS error."""
    delta = 255.0 - rgb
    basis = 255.0 - foreground
    opacity = np.clip((delta @ basis) / (basis @ basis), 0.0, 1.0)
    predicted = opacity[..., None] * basis
    error = np.sqrt(np.mean((delta - predicted) ** 2, axis=-1))
    return opacity, error


def main() -> None:
    image = Image.open(SOURCE).convert("RGBA")
    rgba = np.asarray(image).copy()
    rgb_u8 = rgba[..., :3]
    rgb = rgb_u8.astype(np.float32)
    height, width = rgb.shape[:2]

    # Use the logo's dominant orange so edge pixels can be decontaminated from white.
    colors = Counter(map(tuple, rgb_u8.reshape(-1, 3).tolist()))
    orange = np.array(
        next(
            color
            for color, _ in colors.most_common()
            if color[0] > 180 and color[1] < 170 and color[2] < 130
        ),
        dtype=np.float32,
    )
    black = np.zeros(3, dtype=np.float32)

    opacity_black, error_black = fit_over_white(rgb, black)
    opacity_orange, error_orange = fit_over_white(rgb, orange)
    use_black = error_black <= error_orange
    fitted_opacity = np.where(use_black, opacity_black, opacity_orange)
    fitted_error = np.where(use_black, error_black, error_orange)

    distance_from_white = np.linalg.norm(255.0 - rgb, axis=-1)
    removable_candidate = (
        (distance_from_white < 48.0)
        | ((fitted_error < 15.0) & (fitted_opacity < 0.992))
    )

    # Find the white separator behind POUR AUTHORITY. It is background too, but its
    # letter counters are enclosed and therefore need explicit inclusion.
    orange_core = (
        (rgb_u8[..., 0] > 180)
        & (rgb_u8[..., 1] < 170)
        & (rgb_u8[..., 2] < 130)
        & ((rgb_u8[..., 0].astype(int) - rgb_u8[..., 1].astype(int)) > 60)
    )
    black_core = rgb_u8.max(axis=-1) < 70
    black_rows = np.flatnonzero(black_core.sum(axis=1) > 12)
    if black_rows.size == 0:
        raise RuntimeError("Could not locate the central wordmark")
    band_top = int(black_rows.min())
    band_bottom = int(black_rows.max())
    while band_top > 0 and not orange_core[band_top - 1].any():
        band_top -= 1
    while band_bottom + 1 < height and not orange_core[band_bottom + 1].any():
        band_bottom += 1

    # Protect the full interior of the seal on every row where orange exists.
    # This retains white rings and lettering even where they touch the separator.
    protected_seal = np.zeros((height, width), dtype=bool)
    for y in range(height):
        orange_x = np.flatnonzero(orange_core[y])
        if orange_x.size and not (band_top <= y <= band_bottom):
            protected_seal[y, int(orange_x.min()) : int(orange_x.max()) + 1] = True
    exterior_candidate = removable_candidate & ~protected_seal

    selected = np.zeros((height, width), dtype=bool)
    selected[band_top : band_bottom + 1] = removable_candidate[
        band_top : band_bottom + 1
    ]

    # Flood-fill only background-like pixels connected to the outside canvas.
    queue: deque[tuple[int, int]] = deque()
    for x in range(width):
        queue.append((0, x))
        queue.append((height - 1, x))
    for y in range(height):
        queue.append((y, 0))
        queue.append((y, width - 1))

    visited = np.zeros((height, width), dtype=bool)
    while queue:
        y, x = queue.popleft()
        if visited[y, x]:
            continue
        visited[y, x] = True
        if not exterior_candidate[y, x]:
            continue
        selected[y, x] = True
        if y:
            queue.append((y - 1, x))
        if y + 1 < height:
            queue.append((y + 1, x))
        if x:
            queue.append((y, x - 1))
        if x + 1 < width:
            queue.append((y, x + 1))

    alpha = np.where(selected, np.rint(fitted_opacity * 255.0), 255).astype(np.uint8)
    fully_transparent = selected & (alpha <= 2)
    alpha[fully_transparent] = 0

    chosen_foreground = np.where(use_black[..., None], black, orange)
    rgba[selected, :3] = np.rint(chosen_foreground[selected]).astype(np.uint8)
    rgba[..., 3] = alpha

    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(rgba, "RGBA").save(OUTPUT, optimize=True)

    visible = alpha > 0
    ys, xs = np.nonzero(visible)
    print(f"saved={OUTPUT}")
    print(f"size={width}x{height} mode=RGBA")
    print(f"orange={tuple(int(v) for v in orange)} band={band_top}:{band_bottom}")
    print(f"transparent_pixels={int((alpha == 0).sum())}")
    print(f"visible_bbox=({xs.min()},{ys.min()},{xs.max() + 1},{ys.max() + 1})")
    print(f"corner_alpha={[int(alpha[0,0]), int(alpha[0,-1]), int(alpha[-1,0]), int(alpha[-1,-1])]}")


if __name__ == "__main__":
    main()
