/** One service per build. Each destination has its own deployment and evidence. */
export const targets = [
  {
    service: "evm",
    framework: "Foundry",
    path: "ethereum/foundry",
    destinations: [
      {
        id: "ethereum",
        chainId: 11155111,
        name: "Ethereum",
        port: 5173,
        network: "ethereum",
        record: "deployments/sepolia.json",
      },
      {
        id: "base",
        chainId: 84532,
        name: "Base",
        port: 5177,
        network: "base",
        record: "deployments/base-sepolia.json",
      },
      {
        id: "robinhood",
        chainId: 46630,
        name: "Robinhood",
        port: 5187,
        network: "robinhood",
        record: "deployments/robinhood-testnet.json",
      },
      {
        id: "monad",
        chainId: 10143,
        name: "Monad",
        port: 5179,
        network: "monad",
        record: "deployments/monad-testnet.json",
      },
    ],
  },
  {
    service: "solana-anchor",
    framework: "Anchor",
    path: "solana/anchor",
    destinations: [
      {
        id: "solana-anchor",
        name: "Solana",
        port: 5175,
        network: "devnet",
        record: "public/deployment.json",
      },
    ],
  },
  {
    service: "solana-pinocchio",
    framework: "Pinocchio",
    path: "solana/pinocchio",
    destinations: [
      {
        id: "solana-pinocchio",
        name: "Solana",
        port: 5191,
        network: "devnet",
        record: "public/deployment.json",
      },
    ],
  },
  {
    service: "sui",
    framework: "Move",
    path: "sui/move",
    destinations: [
      {
        id: "sui",
        name: "Sui",
        port: 5183,
        network: "testnet",
        record: "public/deployment.json",
      },
    ],
  },
  {
    service: "aptos",
    framework: "Move",
    path: "aptos/move",
    destinations: [
      {
        id: "aptos",
        name: "Aptos",
        port: 5185,
        network: "testnet",
        record: "public/deployment.json",
      },
    ],
  },
  {
    service: "stellar",
    framework: "Soroban",
    path: "stellar/soroban",
    destinations: [
      {
        id: "stellar",
        name: "Stellar",
        port: 5181,
        network: "testnet",
        record: "public/deployment.json",
      },
    ],
  },
  {
    service: "thruput",
    framework: "Rust",
    path: "thruput/rust",
    destinations: [
      {
        id: "thruput",
        name: "Thruput",
        port: 5189,
        network: "futurenet",
        record: "public/deployment.json",
      },
    ],
  },
] as const;
