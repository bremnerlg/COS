# Electronics formulas and design rules (numbers computed with ecalc / Python)
Use the ecalc tool for the arithmetic and quote the formula with units in the answer.

## Ohm's law, power, resistor networks
- V = I R, P = V I = I^2 R = V^2 / R. Choose a resistor rated at least 2x its dissipation (9 V across 470 Ohm:
  P = 172 mW -> use a 1/2 W part).
- Series: R = R1 + R2 + ...   Parallel: 1/R = 1/R1 + 1/R2 + ... (two: R1 R2 / (R1 + R2)); 100 || 220 = 68.75 Ohm.
- Divider (unloaded): Vout = Vin R2 / (R1 + R2), R2 = bottom resistor. A load RL in parallel with R2 lowers Vout:
  keep the divider current >= 10x the load current, or buffer it. 5 V -> 3.3 V with R2 = 20k: R1 = 10.30k (E96: 10.2k).

## LEDs, diodes, transistors as switches
- LED series resistor: R = (Vsupply - Vf) / I (3.3 V, Vf 2.0 V, 10 mA -> 130 Ohm). Pick the next standard value UP.
  Typical Vf: red ~1.8-2.2 V, green/blue/white ~2.8-3.4 V (check the LED datasheet).
- Silicon diode drop ~0.6-0.7 V; Schottky ~0.2-0.45 V. Flyback diode across every relay coil / motor / solenoid
  (cathode to +supply) to absorb the inductive kick.
- BJT low-side switch: saturate it with forced beta ~10: Ib = Ic / 10, Rb = (Vdrive - Vbe) / Ib with Vbe ~ 0.7 V,
  Vce(sat) ~ 0.2 V (3.3 V GPIO, Ic = 100 mA -> Ib = 10 mA, Rb = 260 Ohm; check the GPIO current limit!).
- MOSFET switch: Vgs(th) is where it STARTS to conduct; use a logic-level part whose Rds(on) is specified at
  Vgs = 2.5 V or 4.5 V for 3.3 V drive. Add a 10-100 Ohm gate resistor and a 10k-100k gate pull-down.
- Zener shunt regulator: R = (Vin - Vz) / (Iz + IL) (12 V -> 5.1 V, Iz 5 mA, IL 20 mA -> 276 Ohm).

## RC, RL, LC circuits and filters
- Time constant tau = R C (RL: tau = L / R). Charging: V(t) = Vs (1 - e^(-t/tau)): 63.2 % at 1 tau, 95.0 % at 3 tau,
  99.33 % at 5 tau. Discharging: V(t) = V0 e^(-t/tau).
- First-order RC low-pass/high-pass -3 dB cutoff: fc = 1 / (2 pi R C) (10k + 100 nF -> 159.2 Hz;
  1 kHz with 10 nF needs R = 15.9k). Roll-off 20 dB/decade per pole.
- LC resonance: f0 = 1 / (2 pi sqrt(L C)) (10 uH + 100 nF -> 159.2 kHz). Series RLC: Q = (1/R) sqrt(L/C).
- Energy: capacitor E = C V^2 / 2 (1000 uF at 12 V = 72 mJ); inductor E = L I^2 / 2.
- Reactance: Xc = 1 / (2 pi f C), XL = 2 pi f L.

## Op-amps (ideal: no input current, V+ = V- with negative feedback)
- Inverting: G = -Rf / Rin (10k, 100k -> -10). Input impedance = Rin.
- Non-inverting: G = 1 + Rf / Rg. Voltage follower (buffer): G = 1.
- Summing (inverting): Vout = -Rf (V1/R1 + V2/R2 + ...). Difference amp (R1 = R3, R2 = R4): Vout = (R2/R1)(V2 - V1).
- Real op-amps: output swing limits (use rail-to-rail parts at 3.3 V), gain-bandwidth product, input offset.

## Digital interfacing, I2C, ADC, signals
- ESP32 GPIOs are 3.3 V and NOT 5 V tolerant: VIH(max) = VDD + 0.3 V (esp32-wroom-32 datasheet PDF p.26).
  Use a divider, level shifter or open-drain + pull-up to 3.3 V.
- I2C pull-up: Rp(min) = (VDD - VOL) / IOL = (3.3 - 0.4) / 3 mA = 967 Ohm;
  Rp(max) = t_r / (0.8473 Cb): 100 pF bus -> 11.8k (100 kHz, t_r 1000 ns), 3.54k (400 kHz, t_r 300 ns).
- ADC: LSB = Vref / 2^N (12-bit, 3.3 V -> 805.7 uV). ESP32 ADC effective range depends on attenuation
  (12 dB: 150-2450 mV).
- Sine: Vrms = Vpk / sqrt(2) = 0.7071 Vpk; Vpp = 2 Vpk. dB: 20 log10(V2/V1), 10 log10(P2/P1) (-3 dB = 0.707 in voltage).
- Decoupling: 100 nF ceramic at every IC supply pin, as close as possible, plus 10 uF bulk per board/regulator.
- Linear regulator dissipation: P = (Vin - Vout) I_load (keep within the package's thermal limit; check dropout).
- Battery life (rough) = capacity (mAh) / average current (mA) x 0.7-0.8.

## ngspice netlist templates (simulate with the verify tool on a .cir file; ngspice manual PDF p.425)
```spice
* RC low-pass: AC sweep and -3 dB point
V1 in 0 AC 1
R1 in out 4.7k
C1 out 0 10n
.ac dec 100 10 1Meg
.meas ac fc WHEN vdb(out)=-3
.end
```
```spice
* divider operating point and a transient step
V1 in 0 PULSE(0 12 0 1u 1u 5m 10m)
R1 in out 10k
R2 out 0 6.8k
.op
.tran 10u 10m
.meas tran vmax MAX v(out)
.end
```
Components: `Rname n1 n2 value`, `Cname n+ n- value`, `Lname n+ n- value`, `Dname anode cathode model`,
`Qname C B E model` (BJT), `Mname D G S B model`; `.model D1N4148 D(Is=2.52n N=1.752 Rs=0.568)`. Ground node = 0.
