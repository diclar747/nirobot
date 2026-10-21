import { Ui } from '../Ui';
import '../../styles/partner.css';

/** Estrella «Socio verificado». `overlay` la apoya sobre la esquina de un avatar; sin él va en línea, con o sin texto. */
export function PartnerBadge({ overlay, label, size = 12 }: { overlay?: boolean; label?: boolean; size?: number }) {
  return (
    <span className={`partner-star${overlay ? ' is-overlay' : ''}${label ? ' has-label' : ''}`} title="Socio verificado" role="img" aria-label="Socio verificado">
      <Ui name="star" size={size} />
      {label && <span>Socio verificado</span>}
    </span>
  );
}
