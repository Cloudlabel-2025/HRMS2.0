package com.cloudlabel.hrms;

import com.getcapacitor.BridgeActivity;
import android.os.Bundle;

public class MainActivity extends BridgeActivity {
    @Override public void onCreate(Bundle savedInstanceState) {
        registerPlugin(HrmsDevicePlugin.class);
        super.onCreate(savedInstanceState);
    }
}
