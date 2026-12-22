#!/bin/sh
# Step 1 (CHOOSE): the same seven views of every leading candidate, one after the other (the GPU is shared).
#   sh scripts/car-m4/choose.sh            -> work/car-m4/choose/<tag>-<view>.png and <tag>.log
cd "$(dirname "$0")/../.." || exit 1
B=tools/blender/Blender.app/Contents/MacOS/Blender
OUT=work/car-m4/choose
VIEWS=${VIEWS:-front34,rear34,side,chase,cockpit,wheel,zebra_front}
mkdir -p "$OUT"
run() {
  tag=$1; shift
  "$B" -b --factory-startup --disable-autoexec -P scripts/car-m4/choose_render.py -- --out "$OUT" --tag "$tag" \
      --views "$VIEWS" --samples "${SAMPLES:-40}" --size "${SIZE:-1280x720}" "$@" > "$OUT/$tag.log" 2>&1
  grep -E "^CHOOSE|^RENDERED|Error|Traceback" "$OUT/$tag.log"
}
# A: Assetto Corsa car folder "M4_G82_TND" (kn5), the 2021 G82 Competition
run a-ac-g82 --in work/car-m4/b20-ac-as-bmw-m4-g82-manual/as_bmw_m4_g82_manual/bmw_m4_g82.kn5 \
    --tex-dir work/car-m4/adapt/tex-src --paint-re '^CSR2_CarPaint' --tyre-re 'CSR2_Wheel1A_Tire'
# B: "2024 BMW M4 Coupe Competition" (glb), the facelift; option parts stacked in place are hidden
# (the file has four P Zero tyres but only three Michelin ones, so the P Zero set is the one kept)
run b-lci-2024 --in work/car-m4/b01-gerda-2024-m4-competition/m4.glb --paint-re '^M4_2024_paint' --tyre-re 'tire_pzero' \
    --hide-re 'tire_michelin|brakedisc_._carbon|brakedisc_R|caliper_F._(gold|red|white|yellow)|_csl|M4_2024_v8_|M4_2024_unused|body_ground'
# C: "BMW M4 G82" by 3D Cars Studio (glb, 1.39 M triangles)
run c-3dc-g82 --in work/car-m4/scout-a/dl-tv/619cbda6bcea463a987c154c19ef67b1/619cbda6bcea463a987c154c19ef67b1_4096.glb \
    --paint-re '^the_car_body' --tyre-re 'wheel\.001'
echo CHOOSE_DONE
