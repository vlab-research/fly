import { useEffect, useState } from 'react';

/*
 * Gives focus back to whatever opened a dialog. antd only does this for a
 * dialog that stays mounted while hidden.
 */
const useReturnFocus = () => {
  const [opener] = useState(() => document.activeElement);
  useEffect(() => () => {
    if (opener && document.contains(opener)) opener.focus();
  }, [opener]);
};

export default useReturnFocus;
