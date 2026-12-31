import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { AgentPanel } from '../../web/src/components/agent/AgentPanel';

// Load the router and panel through Vite so they share the same router context.
export function renderAgentPanel() {
  return renderToStaticMarkup(<MemoryRouter><AgentPanel dock="sidebar" /></MemoryRouter>);
}
