// @vitest-environment jsdom
import { test, expect } from 'vitest'
import React from 'react'
import { render, screen } from '@testing-library/react'
test('renders', () => { render(React.createElement('h1', null, 'Hi')); expect(screen.getByText('Hi')).toBeTruthy(); expect(document.querySelectorAll('h1').length).toBe(1) })
