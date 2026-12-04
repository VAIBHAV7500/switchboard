/**
 * Two icons that trade places on an infrequent state change: both stay mounted in one grid cell and cross-fade
 * (scale 0.25 → 1, blur 4px → 0, 300ms). Reduced motion keeps only the fade. Wrap them in `grid place-items-center`.
 */
export const iconLayer = "[grid-area:1/1] transition-[opacity,filter,scale] duration-300 ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:scale-100 motion-reduce:blur-[0px]";
export const iconShown = "scale-100 opacity-100 blur-[0px]";
export const iconHidden = "scale-[0.25] opacity-0 blur-[4px]";
