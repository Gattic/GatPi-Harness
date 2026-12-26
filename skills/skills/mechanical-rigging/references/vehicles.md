# Vehicles

## What the eye checks

1. Wheels turn as far as the car travels. 2. Tyres stay on the ground. 3. The body reacts before and after everything the driver does. 4. In a bend the front wheels point where the car goes, and the rear follows a tighter line.
`drive_vehicle.py` does all four. The rest is performance.

## Numbers

| | small car | van, truck | sports car | heavy tank |
|---|---|---|---|---|
| Wheelbase, m | 2.5 | 3.5 to 6 | 2.5 | |
| Wheel radius, m | 0.30 | 0.40 to 0.50 | 0.34 | 0.35 (road wheels) |
| Largest steering angle | 35 to 40 | 40 to 50 | 32 | turns on the spot |
| Tightest turn, radius to the rear axle, m | 4.5 | 6 to 10 | 5.5 | 0 |
| 0 to 100 km/h, s | 11 | 20 to 40 | 4 | |
| Full braking, m/s² | 8 to 9 | 6 to 7 | 10 to 11 | 5 |
| Body frequency, Hz (how fast it rocks) | 1.2 to 1.5 | 1.5 to 2 (empty), 1.2 (loaded) | 2 to 2.5 | 1 |
| Pitch in full braking, deg | 2 to 3 | 2 | 1 | 3 to 5 |
| Lean in a fast bend, deg | 3 to 5 | 4 to 7 | 1.5 | |

100 km/h is 27.8 m/s, 50 km/h is 13.9 m/s: at 24 fps, 58 cm a frame. `--softness` goes from 0.5 (sports car) through 1 to 2 (old limousine, loaded truck, cartoon).

## Driving that reads

- **The driver acts first.** Steering wheel, then the front wheels, then the nose, then the body leans, then the rear. Two to four frames each.
- **Setting off:** nose lifts, holds, sinks when the gear changes. **Braking:** nose dips, and at the final stop it comes back up with one small rock. A car that stops without that last nod was stopped by a computer.
- Speed changes are long. From 50 km/h to a standstill in comfort takes 3 to 4 seconds; full braking 1.6.
- Bends: brake before, constant through, accelerate out of it.
- Give the path waypoints that a driver would choose: wide, close to the inner kerb, wide again.

## On rough ground

Give the ground as `--ground Object`: wheels are placed on what lies under their round shape, so that small holes do not swallow them. Springs have ends; if the report says that the suspension is at its stops, the wheels
leave the ground or cut in there: raise `travel`, smooth the ground, or let it jump on purpose. A real jump: take the body off `drive_vehicle.py` for that stretch, let it fall as an exact parabola (see `character-animation`,
flight), wheels hanging at the lower stop, then land: springs fully in, one rebound of a third, done after about a second.

## Skids and drifts

A drift is a deliberate break of the rule: the nose points into the bend by 20 to 40 degrees more than the path, the front wheels point *out* of it (along the path), the rear wheels spin 1.3 to 2 times too fast.
Drive the path normally first, then add the angle on `root` and counter-steer on `steering`. Locked wheels stand still; ABS lets them turn at about 85 % of the speed.

## Tracks

`track` lays copies of one link round the wheels, evenly spaced, and lets the band turn all wheels with their own radius. The control `CTL-<Link>` moves the band by metres. A tank turns by running the two bands at different
speeds, on the spot in opposite directions: distance per band = angle in radians × half the width between the bands. The upper run sags between the return rollers when it stands and straightens under power.
For more than one or two such vehicles use a plain band with a scrolling texture; the wheels stay as they are.

## Trailers, trains, two wheels

- **Trailer:** a second rig whose pivot is the hitch. Its axle always follows the hitch: turn per step = step length × sin(hitch angle) / distance hitch to axle. Simulate forward, then bake. In reverse it does the opposite of what one expects: keep reversing short.
- **Train:** each bogie sits on the curve by distance; the coach body spans its two bogies. Nothing leans except on banked track.
- **Bicycle, motorcycle:** leans by atan(v² / (g × radius)): 10 m/s in a 20 m bend is 27 degrees. Counter-steer: a small push of the bar to the *outside* just before the lean. The rider's head stays upright.
- **Aircraft:** banks into a turn by the same formula; the nose does not turn without a bank. Propellers and rotors above about 10 turns a second are discs, not blades. Flaps, gear and doors are ordinary hinges with 3 to 8 seconds of travel.
- **Boats:** pitch and roll slowly (3 to 6 s for a small boat, 10 to 15 s for a ship), the bow goes up under power, they lean *into* a turn if fast and small, outwards if big and slow.

## For games

The game usually drives the wheels itself. Deliver: root on the ground in the middle of the wheels, one bone per wheel at its centre with a clean axis, radius of each wheel, body separate from the wheels, collision without the wheels (`make_colliders.py --ucx`
in `game-ready-characters`), a steering wheel with its ratio (road cars 14 to 18 to 1, about 2.5 to 3 turns from stop to stop).
