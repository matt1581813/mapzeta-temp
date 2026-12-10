// Scalar Cesium reference cases, updated for covered energy and normalized blur (Apache-2.0).
export const cases=[
  {
    "input": {
      "stage": "bright",
      "source": [
        0,
        0,
        0,
        0
      ],
      "bloom": [
        0,
        0,
        0,
        0
      ],
      "radius": 1
    },
    "expected": [
      0,
      0,
      0,
      0
    ],
    "epsilon": 0.00001
  },
  {
    "input": {
      "stage": "bright",
      "source": [
        4,
        2,
        1,
        0.25
      ],
      "splitFootprint": true,
      "bloom": [
        0,
        0,
        0,
        0
      ],
      "radius": 1
    },
    "expected": [
      0.0033194264398909053,
      0.0016597132199454526,
      0.0008298566099727263,
      0
    ],
    "epsilon": 0.00001
  },
  {
    "input": {
      "stage": "blur",
      "source": [
        0.25,
        0.5,
        1,
        0
      ],
      "bloom": [
        0,
        0,
        0,
        0
      ],
      "radius": 1
    },
    "expected": [
      0.25,
      0.5,
      1,
      0
    ],
    "epsilon": 0.00001
  },
  {
    "input": {
      "stage": "composite",
      "source": [
        0.1,
        0.2,
        0.3,
        0.25
      ],
      "bloom": [
        0.4,
        0.3,
        0.2,
        0
      ],
      "radius": 1
    },
    "expected": [
      0.5,
      0.5,
      0.5,
      0.25
    ],
    "epsilon": 0.00001
  },
  {
    "input": {
      "stage": "composite",
      "source": [
        0.1,
        0.2,
        0.3,
        0.25
      ],
      "bloom": [
        0.4,
        0.3,
        0.2,
        0
      ],
      "radius": 0
    },
    "expected": [
      0.1,
      0.2,
      0.3,
      0.25
    ],
    "epsilon": 0.00001
  }
] as const;
export const chain=[
  {
    "black": false,
    "expected": [
      4.791659897817892,
      2.395829948908946,
      1.197914974454473,
      1
    ],
    "epsilon": 0.01
  },
  {
    "black": true,
    "expected": [
      0,
      0,
      0,
      1
    ],
    "epsilon": 0.01
  }
] as const;
