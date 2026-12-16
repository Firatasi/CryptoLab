import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { FieldGroup, SelectInput } from '@/shared/ui/FormControls';

function FilterHarness() {
  const [side, setSide] = useState<'ALL' | 'LONG' | 'SHORT'>('ALL');
  const [recordType, setRecordType] = useState('CLOSED_ONLY');

  return (
    <div>
      <FieldGroup label="Yön Filtresi">
        {(id) => (
          <SelectInput
            id={id}
            value={side}
            onChange={(e) => setSide(e.target.value as 'ALL' | 'LONG' | 'SHORT')}
          >
            <option value="ALL">Tümü (LONG + SHORT)</option>
            <option value="LONG">▲ LONG</option>
            <option value="SHORT">▼ SHORT</option>
          </SelectInput>
        )}
      </FieldGroup>

      <FieldGroup label="Kayıt Türü">
        {(id) => (
          <SelectInput
            id={id}
            value={recordType}
            onChange={(e) => setRecordType(e.target.value)}
          >
            <option value="CLOSED_ONLY">Kapanan İşlemler (Tümü)</option>
            <option value="PARTIAL_CLOSED">Yalnız Kısmi Kapanışlar</option>
            <option value="ALL">Açık Pozisyonlar Dahil</option>
          </SelectInput>
        )}
      </FieldGroup>

      <div data-testid="selected-summary">
        {side}|{recordType}
      </div>
    </div>
  );
}

describe('SelectInput özel açılır menüsü ve koyu mod seçim stili', () => {
  it('tıklandığında özel temalı listeyi açar, hover ile vurguyu günceller ve sabit bırakmaz', async () => {
    const user = userEvent.setup();
    render(<FilterHarness />);

    const sideTrigger = screen.getByRole('button', { name: 'Tümü (LONG + SHORT)' });
    expect(sideTrigger).toHaveTextContent('Tümü (LONG + SHORT)');
    expect(sideTrigger).toHaveAttribute('data-open', 'false');

    await user.click(sideTrigger);
    expect(sideTrigger).toHaveAttribute('data-open', 'true');

    const menu = screen.getByRole('menu');
    expect(menu).toHaveAttribute('data-select-menu');

    const optAll = screen.getByRole('menuitemradio', { name: 'Tümü (LONG + SHORT)' });
    const optLong = screen.getByRole('menuitemradio', { name: '▲ LONG' });
    const optShort = screen.getByRole('menuitemradio', { name: '▼ SHORT' });

    expect(optAll).toHaveAttribute('data-selected', 'true');
    expect(optLong).toHaveAttribute('data-highlighted', 'false');

    fireEvent.mouseEnter(optLong);
    expect(optLong).toHaveAttribute('data-highlighted', 'true');

    fireEvent.mouseEnter(optShort);
    expect(optLong).toHaveAttribute('data-highlighted', 'false');
    expect(optShort).toHaveAttribute('data-highlighted', 'true');

    fireEvent.mouseLeave(menu);
    expect(optShort).toHaveAttribute('data-highlighted', 'false');

    await user.click(optLong);
    expect(screen.getByTestId('selected-summary')).toHaveTextContent('LONG|CLOSED_ONLY');
    expect(sideTrigger).toHaveTextContent('▲ LONG');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('klavye ok tuşları ve Enter/Escape ile seçimi yönetir ve user.selectOptions ile uyumlu çalışır', async () => {
    const user = userEvent.setup();
    render(<FilterHarness />);

    const recordTrigger = screen.getByRole('button', { name: 'Kapanan İşlemler (Tümü)' });
    recordTrigger.focus();

    fireEvent.keyDown(recordTrigger, { key: 'ArrowDown' });
    expect(screen.getByRole('menu')).toBeInTheDocument();

    fireEvent.keyDown(recordTrigger, { key: 'ArrowDown' });
    fireEvent.keyDown(recordTrigger, { key: 'Enter' });

    expect(screen.getByTestId('selected-summary')).toHaveTextContent('ALL|PARTIAL_CLOSED');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText('Kayıt Türü'), 'ALL');
    expect(screen.getByTestId('selected-summary')).toHaveTextContent('ALL|ALL');
    expect(recordTrigger).toHaveTextContent('Açık Pozisyonlar Dahil');
  });

  it('index.css açık/koyu mod ::selection ve özel select hover kurallarını içerir', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8');
    expect(css).toContain('html.dark ::selection');
    expect(css).toContain('background-color: #14b8a6');
    expect(css).toContain('color: #080b0e');
    expect(css).toContain('html.dark [data-select-option]');
    expect(css).toContain('html.dark [data-select-menu]');
  });
});
