import type { UseFormReset } from 'react-hook-form';
import type { CheckFormData } from './check-form-schema';

/**
 * Fill the check form with a stored check, for Edit and Duplicate.
 *
 * `reset(values)` alone also makes those values the form's defaults, and every
 * later bare `reset()` (on close and after a save) then brings that check back
 * in place of the empty New Check form. So the defaults are kept.
 */
export const fillCheckForm = (form: { reset: UseFormReset<CheckFormData> }, values: CheckFormData): void => {
  form.reset(values, { keepDefaultValues: true });
};
