import React, { useState, useEffect } from 'react';
import { X, Navigation as NavIcon, ArrowUp, ArrowUpLeft, ArrowUpRight, CornerUpLeft, CornerUpRight, RotateCcw, Flag, Play, Loader2 } from 'lucide-react';
import { formatDistance, formatDuration, haversine } from '../lib/api';

function maneuverIcon(step) {
  if (!step) return <ArrowUp />;
  const t = step.type; const m = step.modifier;
  if (t === 'arrive') return <Flag />;
  if (t === 'depart') return <NavIcon />;
  if (t === 'roundabout' || t === 'rotary') return <RotateCcw />;
  if (m === 'left' || m === 'sharp left') return <CornerUpLeft />;
  if (m === 'right' || m === 'sharp right') return <CornerUpRight />;
  if (m === 'slight left') return <ArrowUpLeft />;
  if (m === 'slight right') return <ArrowUpRight />;
  return <ArrowUp />;
}

export default function NavigationPanel({ route, currentStep, destination, onCancel, onFinish, navStarted, onStart, rerouting, userPos }) {
  const steps = route?.steps || [];
  const step = steps[currentStep] || steps[0];
  const remainingSteps = steps.slice(currentStep);
  // OSRM step.distance is the road length AFTER the maneuver, so measure the
  // distance to the next maneuver from the current position.
  const lead = userPos && step?.location
    ? haversine(userPos.lat, userPos.lon, step.location[1], step.location[0])
    : 0;
  const remainingDist = lead + remainingSteps.reduce((a, s) => a + (s.distance || 0), 0);
  const prev = steps[currentStep - 1];
  const speedStep = prev && prev.distance > 0 ? prev : step;
  const leadDur = speedStep && speedStep.distance > 0 ? lead * (speedStep.duration || 0) / speedStep.distance : 0;
  const remainingDur = remainingSteps.reduce((a, s) => a + (s.duration || 0), 0) + leadDur;

  // Ceas digital în panoul superior (doar în navigare)
  const [currentTime, setCurrentTime] = useState(new Date());
  useEffect(() => {
    if (!navStarted) return;
    const interval = setInterval(() => {
      setCurrentTime(new Date());
    }, 1000);
    return () => clearInterval(interval);
  }, [navStarted]);

  const formattedTime = currentTime.toLocaleTimeString('ro-RO', { hour: '2-digit', minute: '2-digit', hour12: false });

  return (
    <>
      {navStarted && step && (
        <div className="absolute left-2 right-2 z-30" style={{ top: 'calc(0.5rem + env(safe-area-inset-top, 0px))' }}>
          <div className="bg-white/20 backdrop-blur-sm border border-white/30 rounded-2xl shadow-lg px-3 py-2.5 flex items-center justify-between gap-2.5">
            <div className="flex items-center gap-2.5 flex-1 min-w-0">
              <div className="w-11 h-11 rounded-xl bg-amber-500/80 flex items-center justify-center text-white shrink-0">
                {React.cloneElement(maneuverIcon(step), { size: 24 })}
              </div>
              <div className="flex-1 min-w-0">
                <div className="text-[12px] text-amber-700 font-semibold leading-none mb-0.5">
                  peste {formatDistance(lead)}
                </div>
                <div className="text-[14px] leading-tight line-clamp-2 text-black font-medium">{step.instruction}</div>
              </div>
            </div>
            <div className="text-black font-mono text-base font-bold bg-white/30 px-3 py-1.5 rounded-full shrink-0">
              {formattedTime}
            </div>
          </div>
          {rerouting && (
            <div className="mt-2 mx-auto w-fit bg-black/40 backdrop-blur-sm text-white text-[12px] rounded-full px-3 py-1.5 flex items-center gap-2">
              <Loader2 size={14} className="animate-spin" />
              Recalculez ruta…
            </div>
          )}
        </div>
      )}

      <div className="absolute bottom-0 left-0 right-0 z-30 bg-white/20 backdrop-blur-sm border-t border-white/30 rounded-t-2xl px-3 pt-3 pb-[max(env(safe-area-inset-bottom),12px)]">
        {!navStarted ? (
          <>
            <div className="flex items-start justify-between gap-2 mb-3 min-w-0">
              <div className="flex-1 min-w-0">
                <div className="text-[11px] text-black/70 leading-none mb-1">Rută</div>
                <div className="flex items-baseline gap-2 flex-wrap">
                  <div className="text-[22px] font-bold text-black leading-none">{formatDuration(remainingDur)}</div>
                  <div className="text-[14px] text-black/70 leading-none">{formatDistance(remainingDist)}</div>
                </div>
                {destination?.label && (
                  <div className="text-[12px] text-black/60 truncate mt-1">{destination.label}</div>
                )}
              </div>
              <button onClick={onCancel} className="w-9 h-9 rounded-full bg-black/10 border border-black/20 flex items-center justify-center text-black shrink-0">
                <X size={18} />
              </button>
            </div>
            <button onClick={onStart} className="w-full py-3.5 rounded-xl bg-amber-500 text-white font-semibold flex items-center justify-center gap-2">
              <Play size={20} fill="currentColor" /> Pornire
            </button>
          </>
        ) : (
          <div className="flex items-center justify-between gap-2 min-w-0">
            <div className="flex-1 min-w-0">
              <div className="text-[11px] text-black/70 leading-none mb-1">Până la destinație</div>
              <div className="flex items-baseline gap-2 flex-wrap">
                <div className="text-[18px] font-bold text-black leading-none">{formatDuration(remainingDur)}</div>
                <div className="text-[13px] text-black/70 leading-none">{formatDistance(remainingDist)}</div>
              </div>
              {destination?.label && <div className="text-[11px] text-black/60 truncate mt-1">{destination.label}</div>}
            </div>
            <button onClick={onFinish || onCancel} className="px-3.5 py-2.5 rounded-xl bg-red-500 text-white text-[13px] font-semibold">
              Termină
            </button>
          </div>
        )}
      </div>
    </>
  );
}
