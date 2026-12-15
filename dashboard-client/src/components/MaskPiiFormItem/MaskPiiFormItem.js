import React from 'react';
import { Form, Switch } from 'antd';

// Shared by every export form. The exporter defaults mask_pii to true, so the
// form's initial value must be true as well.
const MaskPiiFormItem = () => (
  <Form.Item
    label="Mask participant IDs"
    name="mask_pii"
    valuePropName="checked"
    extra={
      'Replaces userid (the phone number, for WhatsApp) with a stable pseudonym that '
      + 'is the same across all your exports. Metadata and raw payload columns are '
      + 'not masked and can still contain phone numbers or names.'
    }
  >
    <Switch />
  </Form.Item>
);

export default MaskPiiFormItem;
