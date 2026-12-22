# Crinale GT — design notes and station curves

Our own front-engined 2+2 GT coupe in the class of the big German performance coupes: long bonnet
with a power dome, cabin set rearward, fast roofline into a short deck with a ducktail, flared
arches with the rear haunch as the widest point. It is not a replica of any production car: no
twin vertical grille, no roundel, no model lettering, no plate. The front and rear graphics are
our own (slim swept-back lamps either side of a slit, a wide low hexagonal intake, vertical air
curtains; a dark full-width tail band with three short vertical light blades per side).

Model name used in `spec.json`: **Crinale GT** (id `crinale-gt`). Colour: deep metallic green,
satin bronze-gold wheels.

## 1. Frame and hard points

Blender frame while building: **+X forward, +Y left, +Z up**, metres, origin on the ground at
mid-wheelbase on the centreline. The glb is exported Y-up, which gives the game frame
**+X forward, +Y up, +Z right** (so the driver, on the left, sits at negative glTF Z).

| | value | note |
|---|---|---|
| length | 4.790 | nose x = +2.280, tail x = -2.510 |
| width | 1.890 | arch lips and rear haunch at y = 0.945 |
| height | 1.390 | roof peak at x = -0.50 |
| wheelbase | 2.860 | axles at x = +1.430 / -1.430 |
| track front / rear | 1.620 / 1.610 | wheel centres at y = 0.810 / 0.805 |
| overhang front / rear | 0.850 / 1.080 | |
| tyre radius | 0.340 | 265 mm section, bead seat 0.254 (20 in), flange 0.2715 |
| arch opening radius | 0.366 | 26 mm gap all round |
| ground clearance | 0.125 floor, 0.12 at splitter and sill blades | |
| windscreen | 30.0 deg from horizontal, touchdown x = +0.50, z = 0.975 | plan sweep 0.36 y^2 |
| backlight | 20.5 deg from horizontal through x = -1.45, z = 1.318 | plan sweep 0.25 y^2 |
| side glass | tumblehome 0.34 at the belt, barrel 0.55 /m | |
| driver's eye | x = -0.42, y = +0.37, z = 1.15 | left-hand drive |
| steering wheel hub | x = +0.105, y = +0.37, z = 0.885, axis (-0.9, 0, 0.436) | |

## 2. How the body is defined

The body is one implicit surface `f(x, y, z) = 0` (`coupe/form.py`), a smooth union of two solids,
each a smooth intersection of "view fields" authored from the station curves below:

- **lower body** = side `|y| < W_b(x, z)`, top `z < H_b(x, y)`, nose `x < F(y, z)`,
  tail `x > R(y, z)`, floor
- **greenhouse** = side glass plane `W_g(x, z)`, roof `RF(x, y)`, windscreen plane, backlight plane

Every blend is a C2 polynomial smooth min/max with an explicit radius, so each edge has a chosen
radius (ducktail 5.5 mm, belt 13 mm, fender crown 55 mm, haunch 85 mm, A-pillar 65 mm, C-pillar
95 mm) and nothing balloons. Creases are slope breaks inside one field with a 4-4.5 mm radius:
the shoulder line, the lower character line, the two power-dome creases and the brow line under
the lamps.

The surface is sampled into two structured sheets (`coupe/sheet.py`) whose rows lie on the
character lines, with two tight support rows beside each crease:

- **WRAP**: ribs all the way round the car (buttock planes across the nose, a fan round each
  corner, X stations along the side); rows A0 underside, A1, A2 lower crease, A3 shoulder crease,
  A4 crown apex (45 degree normal), A5 on the inner shoulder loop L4.
- **TOP**: X stations fitted to the bonnet leading edge and the ducktail edge; rows A5 (shared with
  WRAP, so the two weld), A6 seam loop L5, A7 dome crease, A8 centreline.

Shading normals are the analytic gradient of `f`, not facet normals, so highlights are exact and
flow across panel gaps the way they do on a real body.

Panels, glazing and lamp lenses are regions of that one surface (`coupe/panels.py`), cut with
marching squares in sheet space and refined onto the cut curve (`coupe/meshkit.py`). Each cut edge
gets a chamfered return flange chosen by edge class: 4.5 mm panel gaps over a dark inner shell,
30 mm rolled arch lips, intake tunnels, glass rebates. Thin trims (shadow-line window surround,
rubber seals, waist seal, intake surrounds, ceramic frit) are ribbons grown along the surface from
those cut edges.

## 3. Character-line system

| line | where it runs |
|---|---|
| shoulder crease `Z_SH` | soft over the front wheel, crisp from behind the front arch through the door handles and over the haunch into the top of the tail band (z 0.74 -> 0.905) |
| lower line `Z_LOW` | from behind the front arch rising to the rear arch (z 0.335 -> 0.54); the surface below it undercuts by 0.12 |
| crown loop L3 | fender crown -> belt -> haunch crown -> ducktail edge -> nose crown (the 45 degree line between side and top) |
| inner shoulder loop L4 `Y_GB` | bonnet shut line -> glass base -> boot-lid shut line; closes across the nose as the bonnet leading edge x = 2.150 - 0.26 y^2 |
| seam loop L5 `Y_SEAM` | windscreen edge -> carbon-roof seam -> backlight edge |
| dome creases `DOME_Y` | two creases converging forward on the bonnet (y 0.33 -> 0.20), dome height 14 mm |
| brow | z = 0.685 round the nose: above it the face leans back 24 degrees and carries the lamps and the slit |

## 4. Station curves

<!-- BEGIN measured tables (scripts/car3/design_tables.py --write) -->

### Authored station curves (spline knots in `coupe/form.py`)

**Z_B** - lower-body top on the centreline, before the power dome (bonnet / cowl / belt / deck)

| x | -2.56 | -2.47 | -2.42 | -2.30 | -2.05 | -1.60 | -1.00 | -0.40 | +0.20 | +0.48 | +0.73 | +1.08 | +1.43 | +1.78 | +2.03 | +2.19 | +2.30 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| z | 1.104 | 1.094 | 1.086 | 1.079 | 1.076 | 1.058 | 1.020 | 0.990 | 0.972 | 0.960 | 0.936 | 0.900 | 0.868 | 0.846 | 0.822 | 0.795 | 0.752 |

**E_B** - fall of that top surface from the centreline to y = 0.90 (exponent 2.0)

| x | -2.50 | -2.00 | -1.43 | -1.10 | -0.60 | +0.20 | +0.50 | +0.90 | +1.43 | +1.75 | +2.10 | +2.30 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| drop | 0.066 | 0.056 | 0.036 | 0.022 | 0.012 | 0.018 | 0.038 | 0.042 | 0.046 | 0.056 | 0.070 | 0.085 |

**DOME_H** - power-dome height

| x | +0.30 | +0.42 | +0.60 | +1.20 | +1.75 | +2.10 | +2.26 |
|---|---|---|---|---|---|---|---|
| h | 0.000 | 0.006 | 0.012 | 0.014 | 0.011 | 0.004 | 0.000 |

**DOME_Y** - power-dome half width (the two bonnet creases)

| x | +0.20 | +0.50 | +1.43 | +2.25 |
|---|---|---|---|---|
| y | 0.340 | 0.330 | 0.265 | 0.200 |

**Y_W** - plan curve of the widest line of the body side (without arch flares)

| x | -2.60 | -2.40 | -2.20 | -1.95 | -1.70 | -1.43 | -1.20 | -0.90 | -0.50 | +0.00 | +0.50 | +0.90 | +1.20 | +1.43 | +1.65 | +1.90 | +2.10 | +2.30 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| y | 0.830 | 0.868 | 0.900 | 0.926 | 0.939 | 0.942 | 0.934 | 0.921 | 0.909 | 0.905 | 0.906 | 0.912 | 0.921 | 0.926 | 0.921 | 0.908 | 0.888 | 0.860 |

**Z_W** - height of that widest line

| x | -2.60 | -2.40 | -2.00 | -1.43 | -0.95 | -0.60 | +0.00 | +0.90 | +1.43 | +2.30 |
|---|---|---|---|---|---|---|---|---|---|---|
| z | 0.700 | 0.730 | 0.800 | 0.800 | 0.715 | 0.660 | 0.620 | 0.600 | 0.580 | 0.520 |

**Z_SH** - shoulder crease height (front arch -> door -> tail lamp)

| x | -2.60 | -2.40 | -2.20 | -1.95 | -1.70 | -1.43 | -1.20 | -0.90 | -0.50 | +0.00 | +0.50 | +0.90 | +1.20 | +1.43 | +1.65 | +1.90 | +2.10 | +2.30 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| z | 0.905 | 0.905 | 0.903 | 0.898 | 0.890 | 0.878 | 0.866 | 0.851 | 0.834 | 0.814 | 0.796 | 0.776 | 0.757 | 0.742 | 0.726 | 0.706 | 0.690 | 0.672 |

**S_U** - inward lean of the surface above the shoulder crease (dy/dz)

| x | -2.50 | -2.10 | -1.80 | -1.43 | -1.20 | -0.80 | -0.30 | +0.30 | +0.70 | +1.05 | +1.43 | +2.30 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| slope | 0.420 | 0.600 | 0.720 | 0.700 | 0.600 | 0.460 | 0.380 | 0.340 | 0.270 | 0.160 | 0.100 | 0.100 |

**Z_LOW** - lower character line (rises to the rear arch)

| x | -1.15 | -0.90 | -0.50 | +0.00 | +0.50 | +0.90 | +1.30 |
|---|---|---|---|---|---|---|---|
| z | 0.540 | 0.492 | 0.435 | 0.395 | 0.368 | 0.350 | 0.335 |

**K_TOP** - crown radius between body side and top (fender crown / belt / haunch)

| x | -2.60 | -2.30 | -2.00 | -1.43 | -0.95 | -0.55 | +0.25 | +0.55 | +0.95 | +1.43 | +2.00 | +2.30 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| k | 0.045 | 0.060 | 0.080 | 0.085 | 0.034 | 0.013 | 0.013 | 0.026 | 0.050 | 0.055 | 0.050 | 0.045 |

**X_N** - nose face on the centreline below the brow crease

| z | 0.050 | 0.120 | 0.190 | 0.320 | 0.480 | 0.620 | 0.700 | 0.800 | 0.900 |
|---|---|---|---|---|---|---|---|---|---|
| x | 2.200 | 2.243 | 2.262 | 2.274 | 2.280 | 2.277 | 2.270 | 2.262 | 2.254 |

**X_T** - tail face on the centreline (lip, undercut, bumper)

| z | 0.160 | 0.240 | 0.330 | 0.440 | 0.600 | 0.740 | 0.860 | 0.960 | 1.045 | 1.075 | 1.100 | 1.160 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| x | -2.385 | -2.440 | -2.478 | -2.502 | -2.510 | -2.504 | -2.486 | -2.466 | -2.454 | -2.454 | -2.459 | -2.470 |

**Z_FLOOR** - underside

| x | -2.52 | -2.30 | -2.05 | -1.80 | +1.00 | +2.00 | +2.20 | +2.32 |
|---|---|---|---|---|---|---|---|---|
| z | 0.325 | 0.225 | 0.150 | 0.125 | 0.125 | 0.128 | 0.135 | 0.150 |

**Y_GB** - inner shoulder loop L4 in plan: bonnet shut line -> glass base -> boot shut line

| x | -2.45 | -2.10 | -1.80 | -1.50 | -1.20 | -0.80 | -0.40 | +0.00 | +0.30 | +0.60 | +0.90 | +1.43 | +1.75 | +2.00 | +2.20 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| y | 0.645 | 0.668 | 0.705 | 0.745 | 0.781 | 0.815 | 0.830 | 0.829 | 0.820 | 0.803 | 0.792 | 0.772 | 0.748 | 0.712 | 0.670 |

**Z_ROOF** - roof on the centreline (windscreen and backlight planes cut it)

| x | -2.10 | -1.80 | -1.50 | -1.20 | -0.85 | -0.50 | -0.20 | +0.05 | +0.40 |
|---|---|---|---|---|---|---|---|---|---|
| z | 1.185 | 1.263 | 1.322 | 1.362 | 1.386 | 1.390 | 1.377 | 1.350 | 1.296 |

**Y_SEAM** - seam loop L5 in plan: windscreen edge -> roof seam -> backlight edge

| x | -2.45 | -2.05 | -1.85 | -1.60 | -1.35 | -1.00 | -0.60 | -0.25 | +0.10 | +0.40 | +0.55 | +0.90 | +1.43 | +2.10 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| y | 0.600 | 0.590 | 0.566 | 0.552 | 0.560 | 0.578 | 0.588 | 0.598 | 0.628 | 0.668 | 0.672 | 0.640 | 0.580 | 0.500 |

**K_JOIN** - fillet where the greenhouse meets the lower body

| x | -2.20 | -1.95 | -1.60 | -1.25 | -0.90 | +0.15 | +0.50 | +0.90 |
|---|---|---|---|---|---|---|---|---|
| k | 0.050 | 0.070 | 0.055 | 0.020 | 0.007 | 0.007 | 0.024 | 0.030 |

### Side profile (centreline y = 0, heights in m)

| x | top z | underside z | what the top is |
|---|---|---|---|
| +2.25 | 0.733 | 0.147 | bonnet |
| +2.10 | 0.819 | 0.130 | bonnet |
| +1.90 | 0.844 | 0.127 | bonnet |
| +1.65 | 0.867 | 0.126 | bonnet |
| +1.43 | 0.881 | 0.125 | bonnet |
| +1.20 | 0.902 | 0.125 | bonnet |
| +0.90 | 0.932 | 0.125 | bonnet |
| +0.60 | 0.962 | 0.125 | bonnet |
| +0.30 | 1.090 | 0.125 | windscreen |
| +0.00 | 1.264 | 0.125 | windscreen |
| -0.30 | 1.383 | 0.125 | roof |
| -0.60 | 1.391 | 0.125 | roof |
| -0.90 | 1.384 | 0.125 | roof |
| -1.20 | 1.360 | 0.125 | roof |
| -1.43 | 1.313 | 0.125 | roof |
| -1.70 | 1.224 | 0.125 | backlight |
| -1.95 | 1.131 | 0.136 | backlight |
| -2.20 | 1.078 | 0.189 | deck / ducktail |
| -2.40 | 1.084 | 0.266 | deck / ducktail |

Nose and tail faces on the centreline (x at height z):

| z | nose x | tail x |
|---|---|---|
| 0.20 | 2.263 | -2.231 |
| 0.30 | 2.273 | -2.462 |
| 0.40 | 2.278 | -2.495 |
| 0.50 | 2.280 | -2.508 |
| 0.60 | 2.278 | -2.510 |
| 0.68 | 2.272 | -2.508 |
| 0.74 | 2.247 | -2.504 |
| 0.80 | 2.172 | -2.496 |
| 0.90 | 1.220 | -2.478 |
| 1.00 | - | -2.458 |
| 1.06 | - | -2.453 |

### Plan view (half widths in m)

| x | widest y | at z | y at z=0.30 | y at z=0.60 | glass base y (L4) | roof seam y (L5) |
|---|---|---|---|---|---|---|
| +2.25 | 0.435 | 0.48 | 0.402 | 0.400 | 0.659 | 0.482 |
| +2.10 | 0.776 | 0.28 | 0.776 | 0.751 | 0.692 | 0.500 |
| +1.90 | 0.905 | 0.31 | 0.905 | 0.883 | 0.729 | 0.524 |
| +1.65 | 0.940 | 0.64 | (arch) | (arch) | 0.757 | 0.555 |
| +1.43 | 0.943 | 0.72 | (arch) | (arch) | 0.772 | 0.580 |
| +1.20 | 0.943 | 0.63 | (arch) | (arch) | 0.782 | 0.606 |
| +0.90 | 0.912 | 0.60 | 0.901 | 0.912 | 0.792 | 0.640 |
| +0.60 | 0.907 | 0.61 | 0.895 | 0.907 | 0.803 | 0.670 |
| +0.30 | 0.905 | 0.61 | 0.891 | 0.905 | 0.820 | 0.657 |
| +0.00 | 0.905 | 0.61 | 0.890 | 0.905 | 0.829 | 0.616 |
| -0.30 | 0.906 | 0.63 | 0.889 | 0.906 | 0.831 | 0.596 |
| -0.60 | 0.911 | 0.66 | 0.890 | 0.911 | 0.825 | 0.588 |
| -0.90 | 0.921 | 0.70 | 0.903 | 0.920 | 0.808 | 0.581 |
| -1.20 | 0.943 | 0.63 | (arch) | (arch) | 0.781 | 0.568 |
| -1.43 | 0.944 | 0.78 | (arch) | (arch) | 0.754 | 0.556 |
| -1.70 | 0.944 | 0.67 | (arch) | 0.944 | 0.719 | 0.554 |
| -1.95 | 0.926 | 0.79 | 0.914 | 0.923 | 0.685 | 0.578 |
| -2.20 | 0.892 | 0.64 | 0.875 | 0.892 | 0.660 | 0.599 |
| -2.40 | 0.737 | 0.55 | 0.663 | 0.736 | 0.648 | 0.601 |

Plan sweep of the nose and tail faces at z = 0.50 (x at half width y):

| y | nose x | tail x |
|---|---|---|
| 0.00 | 2.280 | -2.508 |
| 0.20 | 2.274 | -2.504 |
| 0.40 | 2.255 | -2.492 |
| 0.50 | 2.237 | -2.480 |
| 0.60 | 2.207 | -2.458 |
| 0.70 | 2.156 | -2.420 |
| 0.80 | 2.069 | -2.352 |
| 0.85 | 2.000 | -2.295 |
| 0.90 | 1.892 | -2.144 |

### Cross sections (station x; half width y at height z, and height z at buttock y)

Half width y(z):

| z | x=+2.10 | x=+1.43 | x=+0.90 | x=+0.00 | x=-0.90 | x=-1.43 | x=-2.20 |
|---|---|---|---|---|---|---|---|
| 0.16 | 0.767 | (arch) | 0.884 | 0.873 | 0.878 | (arch) | - |
| 0.25 | 0.776 | (arch) | 0.895 | 0.884 | 0.895 | (arch) | 0.868 |
| 0.35 | 0.776 | (arch) | 0.907 | 0.896 | 0.908 | (arch) | 0.881 |
| 0.45 | 0.773 | (arch) | 0.910 | 0.903 | 0.916 | (arch) | 0.887 |
| 0.55 | 0.764 | (arch) | 0.912 | 0.905 | 0.919 | (arch) | 0.891 |
| 0.65 | 0.731 | (arch) | 0.912 | 0.905 | 0.921 | (arch) | 0.892 |
| 0.75 | 0.671 | 0.940 | 0.907 | 0.902 | 0.921 | 0.944 | 0.890 |
| 0.85 | - | 0.563 | 0.887 | 0.884 | 0.916 | 0.942 | 0.884 |
| 0.95 | - | - | - | 0.839 | 0.855 | 0.876 | 0.857 |
| 1.05 | - | - | - | 0.796 | 0.790 | 0.744 | 0.609 |
| 1.15 | - | - | - | 0.724 | 0.745 | 0.702 | - |
| 1.25 | - | - | - | 0.257 | 0.689 | 0.642 | - |
| 1.33 | - | - | - | - | 0.634 | - | - |

Top height z(y):

| y | x=+2.10 | x=+1.43 | x=+0.90 | x=+0.00 | x=-0.90 | x=-1.43 | x=-2.20 |
|---|---|---|---|---|---|---|---|
| 0.00 | 0.819 | 0.881 | 0.932 | 1.264 | 1.384 | 1.313 | 1.078 |
| 0.20 | 0.816 | 0.880 | 0.931 | 1.255 | 1.382 | 1.310 | 1.075 |
| 0.40 | 0.800 | 0.859 | 0.910 | 1.230 | 1.373 | 1.299 | 1.066 |
| 0.55 | 0.788 | 0.851 | 0.903 | 1.201 | 1.360 | 1.286 | 1.055 |
| 0.65 | 0.766 | 0.844 | 0.896 | 1.176 | 1.311 | 1.241 | 1.046 |
| 0.75 | 0.603 | 0.836 | 0.889 | 1.129 | 1.141 | 1.037 | 1.034 |
| 0.85 | - | 0.827 | 0.880 | 0.928 | 0.957 | 0.972 | 0.962 |

Feature lines at those stations:

| x | station | shoulder crease z | lower crease z | belt z | crown blend radius | widest-line z |
|---|---|---|---|---|---|---|
| +2.10 | front overhang | 0.690 | - | 0.773 | 0.049 | 0.537 |
| +1.43 | front axle | 0.742 | - | 0.834 | 0.055 | 0.580 |
| +0.90 | behind front arch | 0.776 | 0.350 | 0.886 | 0.049 | 0.600 |
| +0.00 | door | 0.814 | 0.395 | 0.964 | 0.013 | 0.620 |
| -0.90 | ahead of rear arch | 0.851 | 0.492 | 1.001 | 0.030 | 0.706 |
| -1.43 | rear axle | 0.878 | - | 1.022 | 0.085 | 0.800 |
| -2.20 | rear overhang | 0.903 | - | 1.045 | 0.067 | 0.773 |

### Measured on the master surface

| | value | target |
|---|---|---|
| length (nose to tail) | 4.790 | 4.79 |
| width (body) | 1.889 | 1.89 |
| height | 1.391 | 1.39 |
| front overhang | 0.850 | 0.85 |
| rear overhang | 1.080 | 1.08 |
| floor height mid-wheelbase | 0.125 | 0.12 (splitter / sill blades reach 0.12) |
| arch gap (opening radius - tyre radius) | 0.026 | <= 0.035 |

<!-- END measured tables -->

## 5. Panel map and shut lines

4.5 mm gaps everywhere (each panel edge is inset 3.4 mm including its 1.2 mm chamfer).

| panel | bounded by |
|---|---|
| bonnet | L4 (side shut lines and leading edge), trailing edge 15 mm (normal to the glass) ahead of the windscreen |
| front bumper cover | bonnet leading edge above; behind it the radial plane through the lamp tip (wrap angle 55 deg) and the diagonal z = 0.625 + 0.2586 (x - 1.669) down to the arch |
| front fender | that split, the arch, the bonnet shut line on top, the door line x = 0.635 - 0.05 (z - 0.3); its top strip runs back along the bonnet edge to the A-pillar foot at x = 0.405 |
| door | fender line, quarter line x = -0.56 - 0.08 (z - 0.25), bottom z = 0.262, top at the waist seal |
| body side frame | sills, rear quarter, C-pillar, cant rail, A-pillar, header and deck strips (one welded panel) |
| boot lid | L4 on the deck, leading edge 12 mm behind the backlight plane, down the tail face to the top of the band (z = 0.902) |
| rear bumper | below the band; split from the quarter by the radial plane at wrap angle 52 deg and the diagonal z = 0.579 - 0.4866 (x + 1.715) |
| carbon roof | 46 mm inboard of the cant-rail blend, 7 mm from each glass |
| carbon diffuser | z < 0.372, |y| < 0.715 on the tail (50 mm corner radius) |
| glazing | windscreen, backlight, door glass, quarter glass: 4.5 mm thick solids, 5 mm from the body, black frit border 36-40 mm (16 mm on the side glass) |

## 6. Front and rear graphics (our own)

Front, in front view (y, z):

- hexagonal intake: bottom z = 0.205 (half width 0.46), widest 0.60 at z = 0.365, top z = 0.545
  (half width 0.40), 22 mm corner radius, 13 mm gloss-black surround, 80 mm tunnel, eleven 6.5 mm
  slats 34 mm behind the face, dark radiator face 90 mm behind
- air curtains: 46 mm wide slots centred on y = 0.748 + 0.09 (z - 0.39), z 0.232 .. 0.548
- upper slit: z = 0.7225 +/- 0.0165 tapering to nothing at |y| = 0.385
- headlamps: flush clear lens from wrap angle 7 deg to a point at 55 deg on the fender flank,
  lower edge z 0.697 -> 0.716, upper edge z 0.746 -> 0.716; inside, a light blade under the upper
  edge and two projector modules at wrap angles 15.5 and 27 deg
- carbon splitter 34 mm proud at z = 0.145, kept inside the 4.79 m length

Rear:

- dark smoked band z 0.818 .. 0.902 across the tail, wrapping the corners to a point at wrap angle
  ~57 deg; three vertical light blades per side at y = 0.470, 0.575, 0.680 (17 x 60 mm)
- blank plate recess |y| < 0.275, z 0.534 .. 0.666, 14 mm deep
- four round exhaust tips (104 mm) in two pairs at y = +/-0.365 and +/-0.480, z = 0.288
- seven diffuser strakes, red reflectors at y = 0.80, parking sensors in both bumpers
- ducktail: deck rises 16 mm over the last 170 mm to a 5.5 mm-radius trailing edge, 9 mm undercut
  below the lip

## 7. Wheels and brakes

Ten twin-spoke forged design: 10 pairs = 20 spokes, each 15-19 mm wide and 21-42 mm deep with a
crowned face, pairs opening from 26 mm (hub) to 48 mm (rim) centre distance, face concave from
y = 0.107 at the rim to 0.061 at the hub (local +Y = outboard). Barrel with drop centre, hub with
five nuts and a plain cap (no logo). Tyre: four circumferential grooves 6.4 mm deep, shoulder
sipes every third segment, two sidewall ridges and a rim protector, no lettering. Brakes: 380 mm
drilled disc on an alloy bell, six-pot caliper (front trailing, rear leading), shifted 30 mm
inboard so the spokes clear it.

## 8. Look-and-fix log

| pass | what the stills showed | what changed |
|---|---|---|
| 0 form | bar-of-soap sides, flat bonnet, box tail, donut flares | barrel side section with the widest line low, softer haunch, more plan sweep at both ends |
| 1 panels | greenhouse frame missing, jagged glass edges, huge black waist band | fixed the frame complement, thin trims rebuilt as surface ribbons, waist seal measured from the glass plane |
| 2 proportion | droopy 1990s nose, soft fenders, car on stilts, lamp bitten by the bonnet corner | flatter higher bonnet, brow crease, tighter crowns, floor -10 mm, less turn-under, arch gap 32 -> 26 mm, windscreen 27.5 -> 30 deg, bigger framed intake |
| 3 detail | lollipop mirrors, cowl slab (dash poking through), dark invisible calipers, crude strakes | mirrors lowered on a short foot, dash kept under the glass, inner shell facets that cut concave corners dropped, yellow calipers, smaller strakes |
| 4 stance | flares too soft to read, display filling the driver's view | flat 50-60 mm lip band round each arch, lower dimmer display, lower wheel |
| 5 real time | viewer ground lit from the side (wrong normal), no shadows (removed filter type), washed-out tone, bright cabin | fixed ground normal and shadow filter, contrast grade, darker glass, cabin ambient scaled down, contact patch under the car |
| 6 materials and light | carbon roof brighter than the paint, grey tyres, flat even light, panel gaps glowing where the sun caught the flange walls, plain tall tail | carbon base darkened (gloss from the clear coat only), darker rubber, key sun 3.2 -> 5.0 from the front / rear quarter, gap walls dark behind a painted edge, rear corner outlets, door corners radiused, filler-flap line |
| 7 envelope | body 8 mm too wide at the haunch, splitter and sill blades outside the envelope | haunch and lip widths trimmed, blades clamped inside 4.79 x 1.89 m |
| 8 finish | plain dark faces behind the intakes, bright metal accents glaring in the cabin view | diamond wire mesh on every intake backing, dark satin cabin accents, finals rendered at a fixed 256 samples per pixel |

Known gaps (honest list): the surfacing is clean but simpler than a production body (large plain
areas on the front bumper, two creases only on the body side); tyres have no sidewall lettering and
only coarse sipes; the cabin is silhouette-level detail; the viewer's contact occlusion is a faked
patch plus GTAO and its glass is alpha-blended; the exported body is 1.894 m wide at the arch lips
(target 1.89).

## 9. Files

- `build_coupe.py` — one entry script: build, render (Cycles), export the glb.
  `Blender -b --factory-startup -P scripts/car3/build_coupe.py -- --render --samples 256`
- `verify_glb.py` — re-imports the glb in a fresh session, checks the game contract, writes
  `public/assets/car/coupe/spec.json` from what it measured.
- `design_tables.py` — the tables in section 4. `plot_form.py` — quick section plot, no Blender.
- `coupe/form.py` station curves and the implicit body; `sheet.py` sheets; `meshkit.py` cutting,
  flanges, ribbons; `panels.py` shut lines and openings; `body.py` panels and glazing;
  `details.py` lamps, intakes, aero, fittings; `wheels.py`; `interior.py`; `materials.py`;
  `render.py`; `export.py`.
- `hdri/derelict_airfield_01_4k.hdr` — Poly Haven, CC0 1.0 (https://polyhaven.com/a/derelict_airfield_01),
  md5 `40665cda9a09dea8dbc2fe6b9b967308`. The viewer's 2k copy in `dev/car3/assets/` was scaled
  down from it. The asphalt tile is the CC0 `clean_asphalt` already in `public/assets/textures`.
- `dev/car3/` — three.js viewer (WebGPU) and `shoot.mjs` capture script (own Vite server on 5181).
