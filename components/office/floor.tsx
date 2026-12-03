"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useFrame } from "@react-three/fiber";
import { CanvasTexture, Group, LinearFilter, Material, Mesh, RepeatWrapping } from "three";
import { ContactShadows, Html } from "@react-three/drei";
import type { ThreeEvent } from "@react-three/fiber";
import type { AgentStatus, Tier } from "@/lib/agents";
import { TIERS } from "@/lib/agents";
import { FLOOR_D, FLOOR_W, WALL_H, floorLayout, type FloorTheme } from "@/lib/office/layout";
import { Desk } from "@/components/office/desk";

interface Props {
  theme: FloorTheme;
  statuses: Record<string, AgentStatus>;
  statusDetail: Record<string, string>;
  selectedId: string | null;
  focusedTier: Tier | null;
  /** Un agente puntual en foco (se tocó su escritorio, no la alfombra del sector): todos los demás
   * escritorios se desvanecen, carteles incluidos — los carteles son Html de drei, de tamaño fijo
   * en pantalla, y con la cámara tan cerca del elegido terminaban tapándolo igual que un cartel real. */
  focusedAgentId?: string;
  onSelect: (id: string) => void;
  onFocusSector: (tier: Tier | null) => void;
  visible: boolean;
  /** Vista "Ambos": los dos pisos a la vez, cámara bien lejos. Ahí los carteles de sector
   * de un piso pueden terminar en la línea de los agentes del piso de al lado: se esconden,
   * total lo importante en esa vista son los agentes, no el cartel de cada sector. */
  compact?: boolean;
}

function Plant({ position, scale = 1 }: { position: [number, number, number]; scale?: number }) {
  return (
    <group position={position} scale={scale}>
      <mesh position={[0, 0.25, 0]} castShadow>
        <cylinderGeometry args={[0.24, 0.18, 0.5, 14]} />
        <meshStandardMaterial color="#9a6a48" roughness={0.9} />
      </mesh>
      <mesh position={[0, 0.5, 0]}>
        <cylinderGeometry args={[0.22, 0.22, 0.03, 14]} />
        <meshStandardMaterial color="#3b2a1c" roughness={1} />
      </mesh>
      {[0, 0.9, 1.8, 2.7, 3.6, 4.5, 5.4].map((r, i) => (
        <mesh key={i} position={[Math.cos(r) * 0.14, 0.9 + (i % 2) * 0.12, Math.sin(r) * 0.14]} rotation={[Math.cos(r) * 0.5, 0, Math.sin(r) * 0.5]} castShadow>
          <coneGeometry args={[0.13, 0.85, 5]} />
          <meshStandardMaterial color={i % 2 ? "#3f9a4f" : "#2f7d3f"} roughness={0.8} />
        </mesh>
      ))}
    </group>
  );
}

function Lamp({ position, accent }: { position: [number, number, number]; accent: string }) {
  return (
    <group position={position}>
      <mesh position={[0, 0.6, 0]}>
        <cylinderGeometry args={[0.012, 0.012, 1.2, 6]} />
        <meshStandardMaterial color="#222" />
      </mesh>
      <mesh castShadow>
        <coneGeometry args={[0.42, 0.32, 24, 1, true]} />
        <meshStandardMaterial color={accent} roughness={0.35} metalness={0.6} side={2} />
      </mesh>
      <mesh position={[0, -0.12, 0]}>
        <cylinderGeometry args={[0.3, 0.3, 0.02, 24]} />
        <meshStandardMaterial color="#fff3d6" emissive="#ffd9a0" emissiveIntensity={2.2} toneMapped={false} />
      </mesh>
      <pointLight position={[0, -0.3, 0]} intensity={14} distance={9} decay={2} color={accent === "#e2b94d" ? "#ffe2b0" : "#fff6e6"} />
    </group>
  );
}

function applyOpacity(list: Material[], value: number) {
  for (const m of list) {
    m.opacity = value;
    m.transparent = value < 1;
  }
}

export function Floor({ theme, statuses, statusDetail, selectedId, focusedTier, focusedAgentId, onSelect, onFocusSector, visible, compact }: Props) {
  const layout = floorLayout(theme.id);
  const group = useRef<Group>(null);
  const materials = useRef<Material[]>([]);
  const opacity = useRef(visible ? 1 : 0);
  // Las etiquetas HTML se muestran cuando el piso pasa de media opacidad.
  const [labelsShown, setLabelsShown] = useState(visible);

  // Junta todos los materiales del piso una vez montado, para poder desvanecerlos.
  useEffect(() => {
    const list: Material[] = [];
    group.current?.traverse((o) => {
      const m = (o as Mesh).material;
      if (!m) return;
      for (const mat of Array.isArray(m) ? m : [m]) if (!list.includes(mat)) list.push(mat);
    });
    materials.current = list;
    // Estado inicial: el piso oculto arranca invisible, sin esperar al primer frame.
    if (group.current) {
      group.current.visible = opacity.current > 0;
      applyOpacity(list, opacity.current);
    }
  });

  useFrame((_, rawDelta) => {
    const g = group.current;
    if (!g) return;
    const delta = Math.min(rawDelta, 0.1); // en máquinas lentas no saltar el fundido
    const target = visible ? 1 : 0;
    const prev = opacity.current;
    if (Math.abs(prev - target) < 0.002) {
      if (prev !== target) {
        opacity.current = target;
        applyOpacity(materials.current, target);
        g.visible = target > 0;
        if (labelsShown !== visible) setLabelsShown(visible);
      }
      return;
    }
    const next = prev + (target - prev) * (1 - Math.exp(-delta * (visible ? 9 : 24)));
    opacity.current = next;
    g.visible = true;
    applyOpacity(materials.current, next);
    const shown = next > 0.5;
    if (shown !== labelsShown) setLabelsShown(shown);
  });
  const total = layout.reduce((n, s) => n + s.desks.length, 0);
  const wood = useMemo(() => {
    // PRUEBA TEMPORAL (03-12-2026): reemplazo la textura de madera por un cuadriculado trivial para
    // aislar si el problema es el contenido de woodTexture() o la malla/posición del piso en sí.
    const c = document.createElement("canvas");
    c.width = c.height = 64;
    const ctx = c.getContext("2d")!;
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        ctx.fillStyle = (x + y) % 2 === 0 ? "#e08a3c" : "#203050";
        ctx.fillRect(x * 8, y * 8, 8, 8);
      }
    }
    const t = new CanvasTexture(c);
    t.wrapS = t.wrapT = RepeatWrapping;
    t.repeat.set(7, 4.5);
    // PRUEBA: sin mipmaps ni anisotropía, para descartar un problema del driver con mips en un
    // plano grande muy repetido (el mismo woodTexture() con repeat chico en los escritorios sí
    // funciona bien).
    t.generateMipmaps = false;
    t.minFilter = LinearFilter;
    t.anisotropy = 1;
    return t;
  }, [theme.floor, theme.id]);

  function clearFocus(e: ThreeEvent<MouseEvent>) {
    e.stopPropagation();
    onFocusSector(null);
  }

  return (
    <group ref={group} position={[0, theme.y, 0]}>
      {/* losa + parquet */}
      <mesh position={[0, -0.2, 0]} receiveShadow onClick={clearFocus}>
        <boxGeometry args={[FLOOR_W, 0.4, FLOOR_D]} />
        {/* PRUEBA: el mismo mapa en una boxGeometry en vez de planeGeometry, mismo tamaño/posición. */}
        <meshBasicMaterial map={wood} />
      </mesh>
      {/* PRUEBA: escondido para que se vea el techo de la box de arriba sin que lo tape. */}
      <mesh position={[0, 0.005, 0]} rotation={[-Math.PI / 2, 0, 0]} onClick={clearFocus} visible={false}>
        <planeGeometry args={[FLOOR_W, FLOOR_D]} />
        <meshBasicMaterial map={wood} />
      </mesh>
      {/* Pista real (verificada con capturas de pantalla en vivo el 03-12-2026, no a ciegas): el piso
          de madera se veía negro, pero la alfombra de sector (mismo material base, misma luz, SIN
          ContactShadows encima porque ocupa otra malla) se veía bien. ContactShadows acá ocupa
          exactamente el mismo tamaño que todo el piso (scale=[FLOOR_W, FLOOR_D]) y antes tenía
          frames={1}: calcula la sombra UNA sola vez y nunca más. Si esa única foto salió mal (por
          ejemplo, tomada antes de que la escena terminara de acomodarse), queda mal para siempre,
          tapando el piso entero con una textura oscura. Vuelve a recalcular cada frame (el default de
          drei) para sacar esa variable; si esto lo arregla, se puede volver a cachear con más cuidado. */}
      <ContactShadows position={[0, 0.02, 0]} opacity={0.45} scale={[FLOOR_W, FLOOR_D]} blur={2.4} far={3.5} resolution={512} />
      {/* paredes */}
      <mesh position={[0, WALL_H / 2, -FLOOR_D / 2]} receiveShadow>
        <boxGeometry args={[FLOOR_W, WALL_H, 0.2]} />
        <meshStandardMaterial color={theme.wall} roughness={0.95} />
      </mesh>
      {[-FLOOR_W / 2, FLOOR_W / 2].map((x) => (
        <mesh key={x} position={[x, WALL_H / 2, 0]} receiveShadow>
          <boxGeometry args={[0.2, WALL_H, FLOOR_D]} />
          <meshStandardMaterial color={theme.wall} roughness={0.95} />
        </mesh>
      ))}
      {/* zócalos */}
      <mesh position={[0, 0.08, -FLOOR_D / 2 + 0.12]}>
        <boxGeometry args={[FLOOR_W, 0.16, 0.06]} />
        <meshStandardMaterial color="#111" roughness={0.6} />
      </mesh>
      {[-FLOOR_W / 2 + 0.12, FLOOR_W / 2 - 0.12].map((x) => (
        <mesh key={x} position={[x, 0.08, 0]}>
          <boxGeometry args={[0.06, 0.16, FLOOR_D]} />
          <meshStandardMaterial color="#111" roughness={0.6} />
        </mesh>
      ))}
      {/* sectores */}
      {layout.map(({ sector, desks }) => {
        const [cx, cz] = sector.center;
        const [w, d] = sector.size;
        const tier = TIERS.find((t) => t.id === sector.tier)!;
        const focused = focusedTier === sector.tier;
        return (
          <group key={sector.tier}>
            <mesh
              position={[cx, 0.012, cz]}
              rotation={[-Math.PI / 2, 0, 0]}
              receiveShadow
              onClick={(e) => { e.stopPropagation(); onFocusSector(focused ? null : sector.tier); }}
              onPointerOver={(e) => { e.stopPropagation(); document.body.style.cursor = "zoom-in"; }}
              onPointerOut={() => { document.body.style.cursor = "auto"; }}
            >
              <planeGeometry args={[w, d]} />
              {/* Translúcida en vez de un color plano mate: deja ver la madera laqueada de abajo
                  (antes tapaba el piso entero y, con la cámara metida adentro de un sector, se veía
                  todo negro/chato — reportado el 03-12-2026). El color sigue marcando de quién es
                  el sector, solo que como tinte, no como alfombra opaca. */}
              <meshStandardMaterial color={theme.rugs[sector.tier]} roughness={0.3} transparent opacity={0.38} />
            </mesh>
            {focused && (
              <mesh position={[cx, 0.02, cz]} rotation={[-Math.PI / 2, 0, 0]}>
                <ringGeometry args={[Math.min(w, d) / 2 - 0.1, Math.min(w, d) / 2 + 0.08, 64]} />
                <meshBasicMaterial color={theme.accent} transparent opacity={0.5} />
              </mesh>
            )}
            <Lamp position={[cx, 3.4, cz]} accent={theme.accent} />
            {/* Cartel por encima del sector, nunca adelante/abajo de los escritorios: sin foco va
                centrado en el sector y bien arriba, por encima de las cabezas de todos los carteles
                de agentes. Con el sector en foco la cámara queda mucho más cerca (zoom), así que
                distanceFactor baja para que no se vea gigante, y en vez de ir tan arriba (chocaría
                con el header) va apenas por encima de la fila de atrás del sector — sigue siendo
                "por encima", solo que a una escala que entra en el cuadro de esa cámara. */}
            <Html
              transform
              position={focused ? [cx, 3, cz - d / 2 + 0.5] : [cx, 3.8, cz]}
              rotation={[0, 0, 0]}
              distanceFactor={focused ? 3 : 6}
              zIndexRange={[10, 0]}
              style={{ pointerEvents: "none" }}
            >
              <div
                className={`rounded-lg border-2 px-4 py-2 shadow-xl transition ${focused ? "scale-110" : ""}`}
                style={{
                  // En "Ambos" sin nada enfocado (la vista general de los dos pisos) se esconde: ahí
                  // es donde un cartel de sector podía terminar en la línea de los agentes del piso
                  // de al lado. Enfocado sí se muestra (ahí la cámara está cerca, como en un piso solo).
                  visibility: labelsShown && (focused || (!compact && !focusedTier)) ? "visible" : "hidden",
                  borderColor: theme.accent,
                  background: focused ? theme.accent : "rgba(0,0,0,0.92)",
                  boxShadow: `0 0 22px ${theme.accent}${focused ? "" : "80"}`,
                }}
              >
                <div className={`text-xl font-black uppercase leading-none tracking-tight ${focused ? "text-black" : "text-white"}`}>Equipo {tier.label}</div>
                <div className={`mt-1 text-[10px] font-semibold uppercase tracking-[0.25em] ${focused ? "text-black/70" : "text-white/60"}`}>
                  {tier.tagline} · {desks.length} {desks.length === 1 ? "agente" : "agentes"}
                </div>
              </div>
            </Html>
            {desks.map(({ agent, position }, i) => {
              const thisAgentFocused = focusedAgentId === agent.id;
              const otherAgentFocused = !!focusedAgentId && !thisAgentFocused;
              return (
                <Desk
                  key={agent.id}
                  agent={agent}
                  status={statuses[agent.id] ?? "idle"}
                  detail={statusDetail[agent.id]}
                  position={position}
                  deskColor={theme.desk}
                  accent={theme.accent}
                  selected={selectedId === agent.id}
                  seed={i * 1.7 + cx}
                  visible={labelsShown}
                  labelMode={focusedAgentId ? (thisAgentFocused ? "detail" : "hidden") : !focusedTier ? "normal" : focused ? "detail" : "hidden"}
                  dimmed={otherAgentFocused}
                  onSelect={onSelect}
                />
              );
            })}
          </group>
        );
      })}

      {/* cartel de marca en la pared de fondo */}
      <Html transform position={[0, 3.2, -FLOOR_D / 2 + 0.2]} distanceFactor={7} zIndexRange={[10, 0]} style={{ pointerEvents: "none" }}>
        <div className="flex items-center gap-4 rounded-xl border px-6 py-3 shadow-2xl" style={{ visibility: labelsShown ? "visible" : "hidden", background: "#0b0b0d", borderColor: theme.accent }}>
          <div className="grid h-14 w-14 place-items-center rounded-lg text-3xl font-black" style={{ background: theme.accent, color: "#0b0b0d" }}>
            {theme.id === "BNB" ? "B" : theme.id === "AgroScan" ? "A" : "E"}
          </div>
          <div className="max-w-[300px]">
            <div className="text-3xl font-black uppercase leading-none tracking-tight text-white">{theme.name}</div>
            <div className="mt-1 text-[11px] font-semibold uppercase leading-snug tracking-[0.2em]" style={{ color: theme.accent }}>
              {theme.subtitle} · {total} agentes
            </div>
          </div>
        </div>
      </Html>

      <Plant position={[-12, 0, -7]} scale={1.2} />
      <Plant position={[0.3, 0, -7]} />
      <Plant position={[-12, 0, 7]} />
      <Plant position={[12, 0, 0.5]} scale={1.1} />
    </group>
  );
}
